# Formal verification plan

Lease handling and the lifecycle of host processes, VMs and tests have grown complicated enough that reviews and tests no longer convince us they are right, especially against a compromised host process or VM. This plan models them formally in [Quint](https://github.com/quint-co/quint), checks and proves the models, and tests that the TypeScript implementation follows them.

## Goals

- **State the lifecycle protocols precisely,** including what an adversarial host process may do, instead of in prose and code comments.
- **Check and prove their safety and liveness properties** on the models: those that must hold whatever a compromised host process does, and those that an honest host process, whose code isn't hijacked by a sandbox escape, must achieve together with the coordinator, its messages getting across the channel intact.
- **Test that the implementation follows the models**, by replaying model traces against the real classes. This is testing, not proof: it shows agreement on the traces replayed, and the proofs hold of the model only.
- **Make the environment assumptions explicit** (kernel, cgroups, `/proc`, seccomp), so that each property says what it rests on.

Not goals: verifying the TypeScript code itself (no usable prover exists for it), or modelling Wasm, the BEAM or Node internals.

## Tools

| Tool                                                | Use                                                                                            | License    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------- |
| Quint (`@informalsystems/quint`)                    | Specification language, type checker, `quint test`, simulator, `quint run --mbt` traces        | Apache-2.0 |
| [Apalache](https://github.com/apalache-mc/apalache) | Inductive invariants for fixed constants (needs Java)                                          | Apache-2.0 |
| TLC                                                 | Exhaustive checking of small instances, liveness under fairness (`--backend tlc`; needs Java)  | MIT        |
| [Veil](https://github.com/verse-lab/veil) on Lean 4 | Inductive invariants for every value of the constants, Lean proofs, invariant synthesis        | Apache-2.0 |
| Our own replay harness and type generator           | Replay ITF traces against the implementation in `node:test`; Zod schemas from the spec's types | Apache-2.0 |

**Why Quint over plain TLA+:** it is typed (which lets us generate TypeScript types from it, see [Phase 2](#phase-2-types-and-replay)), its simulator runs from npm without Java, and `quint run --mbt` traces name each action taken and its nondeterministic picks. TLA+ is more mature and better at refinement and liveness checking; `quint compile --target tlaplus` keeps it available, and is our way out should Quint stall.

**Why our own harness:** the official replay library, `quint-connect`, is Rust only. A TypeScript port exists (`@firfi/quint-connect`), but it depends on Effect and Vitest and has a single maintainer. What we need is small: run the CLI with a fixed seed, decode ITF values, dispatch on `mbt::actionTaken`, compare states. We use the port as a reference only.

**Known tool issues:** the Veil backend is new (Quint 0.35.0) and has an open soundness bug ([quint-co/quint#2096](https://github.com/quint-co/quint/issues/2096): it can report `[ok]` when two integer states share a fingerprint), and the backends disagree in a few open cases ([#2070](https://github.com/quint-co/quint/issues/2070), [#2072](https://github.com/quint-co/quint/issues/2072), [#2073](https://github.com/quint-co/quint/issues/2073), [#2074](https://github.com/quint-co/quint/issues/2074)). So we pin tool versions, and a "no violation" from one backend is confirmed by another before we rely on it.

## Modelling approach

- **Each host process is honest or compromised.** The models have both, chosen per host process:
  - An **honest** host runs our code: its steps model the serving side ([serve.ts](../packages/core/src/remote/serve.ts), [host-process.ts](../packages/node/src/host-process.ts)) as the coordinator's are modelled, and its VMs may still crash, time out or exceed their limits, as student code makes them.
  - A **compromised** host, one taken over by a sandbox escape, is an explicit adversary: its steps are unconstrained choices among everything the channel lets it send: reply or never reply to any request, report the exit of any VM id (asked for, ended already, or never asked for), report `disposed` falsely, send malformed messages, close the channel.

  Graders are trusted but may fail.

- **Two kinds of properties.** _Safety against any host_ must hold whatever a compromised host does; since it may send anything, including what an honest one sends, these hold with honest hosts too. _Correctness with an honest host_ is what the system must achieve when nothing is compromised, which a compromised host can always prevent: e.g. that an honest host is never taken for lost, and that a VM's end as the coordinator records it is how it ended. Without the second kind, a coordinator that distrusts everything (and grades nothing) would satisfy the models.
- **The channel is modelled abstractly.** The models see the coordinator–host channel as two FIFO queues of messages with a size bound, which deliver what was sent before they close, and refuse a message over the bound by closing. A separate model of the channel itself checks that the transport ([rpc.ts](../packages/core/src/rpc.ts), [frames.ts](../packages/node/src/frames.ts), [ipc-channel.ts](../packages/node/src/ipc-channel.ts)) provides this over a byte stream, whatever its chunk boundaries (see [Phase 1](#phase-1-lease-ownership-and-channel-models)).
- **Fairness only for what we control.** Liveness properties against any host assume fairness of the coordinator and its timers, never of a host process: they must hold however a host behaves. Correctness properties with an honest host may also assume it is fair and timely, i.e. answers before the coordinator's bounds run out.
- **Atomic steps follow the event loop.** JavaScript runs one synchronous segment at a time, between `await`s, callbacks and timer firings. Each model action is one such segment, so a property that the code gets from "nothing is awaited in between" is one the model gets from atomicity, and where the code awaits, the model interleaves.
- **The environment is ghost state.** What the coordinator can't see, such as the set of live OS processes with their uid and cgroup, is a state variable that adversary actions change (escaped code forks a process of its uid, in its cgroup). The coordinator learns of it only through observations, each backed by a stated assumption:

  | Observation                                     | Assumption it rests on                                                                        | Backed by                                   |
  | ----------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------- |
  | A cgroup was removed                            | Removing a cgroup succeeds only if it is empty: no live process was in it                     | Kernel cgroup v2 semantics                  |
  | The `/proc` scan passed                         | A scan that passes the mount and `hidepid` checks sees every live process                     | `/proc` checks in the uid allocator         |
  | No process has uid _u_                          | Only a process of uid _u_, or a privileged one, creates a process of uid _u_                  | Kernel credentials; no `CAP_SETUID` for VMs |
  | A host process runs under `sandbox-exec`        | It creates threads only, no processes, IPC objects or files                                   | seccomp and Landlock; `npm run test:image`  |
  | A host's main thread says a VM's worker stopped | Trusted for scheduling only: if false, properties about turns may fail, but never a verdict's | Design decision                             |

  Properties are then stated over the ghost state and proved from the protocol and these assumptions. Each configuration (confined or not, with or without the launcher) enables a different subset, so the models show what each one relies on.

- **Models are split as the code is.** Each component is a module of pure functions, one per method or event handler, each returning the component's next state and the messages it sends; a system model holds the state variables and wires the components' steps into actions; its properties, scenario tests and instances are modules of their own:

  | File                                                                                     | Contents                                                                                          | Reused by                        |
  | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------- |
  | [vm.qnt](../spec/vm.qnt)                                                                 | How a VM ends                                                                                     | every model that owns VMs        |
  | [wire.qnt](../spec/wire.qnt)                                                             | Messages between coordinator and host, and all a compromised host can send                        | the pool and test session models |
  | [rpc.qnt](../spec/rpc.qnt)                                                               | The requesting side of an `RpcPeer`, generic in its requests: waiting, failed, closing            | grader requests, the pool        |
  | [coordinator.qnt](../spec/coordinator.qnt), [host.qnt](../spec/host.qnt)                 | The two sides of leasing: `Leases`, `VmScope`, `RemoteVmProvider`; `serveVmProvider` and its host | the pool model                   |
  | [leases.qnt](../spec/leases.qnt)                                                         | The system: state, actions, a compromised host                                                    |                                  |
  | [leases_props.qnt](../spec/leases_props.qnt), [leases_test.qnt](../spec/leases_test.qnt) | Invariants and witnesses; scenarios, run by `quint test`                                          |                                  |
  | [leases_instances.qnt](../spec/leases_instances.qnt)                                     | The bounds each check uses: a larger instance to simulate, small ones to check exhaustively       |                                  |

  Bounds are constants, set only in the instances. Each action takes its nondeterministic picks as parameters, so that scenario tests and the replay harness name them.

## Phases

### Phase 0: tooling

- Add `@informalsystems/quint` as a pinned dev dependency, and the models under `spec/` at the workspace root.
- Add `npm run check:spec`: Quint's type checker, `quint test`, and `quint run` against each model's invariants with fixed seeds. Run it in CI, not from `npm run check`: the formal checks run when a model or the code it models changes, not after every local change.
- Add a CI job of its own for the formal checks, which need Node and Quint but not the TypeScript build, so it runs alongside the others: `npm run check:spec`, the replay tests (`npm run test:replay`, which run the code from source), and the checks that need Java (TLC on the small instances, Apalache) and Lean (Veil), with pinned versions, installing Veil ahead with `quint veil install`.
- Document running the checks in the README and the models in a section of [docs/architecture.md](architecture.md).

### Phase 1: lease, ownership and channel models

Model `VmScope` and `Lease` ([owner.ts](../packages/core/src/owner.ts)), `Leases` and `Cleanup` ([leases.ts](../packages/core/src/job/leases.ts)), `Slot` ([slot.ts](../packages/core/src/slot.ts)), and `RemoteVmProvider` ([client.ts](../packages/core/src/remote/client.ts)) with the serving side of its channel ([serve.ts](../packages/core/src/remote/serve.ts), and the serving loop of [host-process.ts](../packages/node/src/host-process.ts)).

- **Coordinator actions:** lease, adopt, hand out, give up (abort signal: job deadline, test closed), dispose, record that a host is stopped or lost, close the scope, release.
- **Honest host actions:** serve a lease (boot the VM, or fail to), run a request on a VM, have a VM end (crash, time out, exceed its output limit), dispose of a VM and wait for its threads, report a VM's exit, close when the channel closes.
- **Compromised host actions:** as under [Modelling approach](#modelling-approach), for any VM id.
- **Timer actions:** the dispose bound (10 s) and the teardown bound (5 s) firing, which close the channel.

Safety properties, against any host:

- Every VM that exists is adopted by a lease's owner or has ended: none belongs to no one.
- No VM is handed out after its lease was given up or its scope closed.
- A job's VMs of a role hold its slot one at a time, from the lease until the lease is gone.
- A report about a VM id that was never asked for makes the host lost.
- The first recorded ending of a channel (stopped or lost) stands.
- `Cleanup` is `clean` only if no VM ended `host_lost` or `unconfirmed`, no lease failed with a lost host, and the release fulfilled; whatever the host did.
- A VM's end is decided once.

Liveness properties against any host, under fairness of the coordinator and timers only:

- `Leases.close()` settles.
- Every slot taken is freed.

Correctness properties with honest hosts:

- The coordinator never takes an honest host for lost or in breach of the protocol: no `host_lost` or `unconfirmed` end, no report of an unknown VM, no message over a bound, no more requests at once than allowed. With honest hosts, `Cleanup` is `clean`.
- An honest host's VM ends, as the coordinator records it, the way it ended in the host (e.g. `crashed`, `timeout`, `output_limit`, `disposed`), with the output it produced up to the limit.
- An honest host reports a VM's exit before it confirms disposing of the VM or failing its lease, and the coordinator learns of the exit first.
- Every request to an honest host gets its reply: each lease is handed out or fails with the host's reason, and each disposal is confirmed. (Under fairness and timeliness of the host.)
- When the channel closes, an honest host disposes of every VM it serves and exits.

Channel model, a small model of its own: a sender's sequence of messages is cut into frames and arrives as byte chunks of any size, and the receiver gets every message whole, once, in order, up to a close; it refuses a message over the bound from its header, without reading its body, and closes; an incomplete frame at close is never delivered. The model also bounds what each side queues: requests served at once (16 for a grader host, none for a sandbox host) and replies waiting behind the one being written.

Checks:

- **Simulation** of a larger instance (three VMs, either host) against the invariants, and of witnesses it must reach, with fixed seeds: in `npm run check:spec`. The simulator picks uniformly among the enabled actions, so the steps that end a job, enabled nearly always, end most traces within a few steps. So each simulated instance has a sampling plan ([leases_sim.json](../spec/leases_sim.json)): weights for the actions of `step`, from which [mbt.mjs](../spec/mbt.mjs) generates a `simStep` that lists each action as often as its weight (the only weighting Quint's simulator has; it allows the same transitions, so model checking, with `step`, is unaffected), and how many traces to sample with each step: mostly weighted, some uniform, which reach the disruptive steps at moments the weights make rare.
- **Coverage of the sample**, measured independently of the model from the traces alone: each action, each value of each enum-like field of the state and each record's combination of them, and each such value an action makes true. `check:spec` requires the plan to take every action of `step` and reach every value the state's types allow (each variant, each boolean), but those the instance lists as unreachable, which it must not reach: weights that go stale, or a model change that stops reaching something, show, and nothing generated is committed. Which combinations and transitions are reachable, the model doesn't say, so `--estimate` only reports what the plan misses of a ten times larger sample. For `leases`, 2000 weighted and 500 uniform traces cover 699 of the 703 features that 20,000 traces reach; 2000 uniform ones cover 632.
- **Scenario tests** (`quint test`) for the cases a reviewer wants to see spelled out.
- **Exhaustive checking with TLC** of small instances (two VMs; an honest host, and a compromised one with one forged message in flight), for the invariants and, under fairness, the liveness properties: in CI. Bounded model checking with Apalache is not used: a lease alone takes some six steps, and at the depths where anything happens, it doesn't finish.
- **Inductive invariants**, which hold for any number of steps: with Apalache for fixed constants (it checks a single step from any state satisfying the invariant, so the depth doesn't matter), and with Veil for all constants. Finding the inductive invariant, stronger than the properties, is the main work of this phase; `--synthesize-invariant` may help.
- **Seeded bugs:** plausible bugs, seeded into copies of the model, must each make a check fail, so that the properties are strong enough to matter.

**Status.** A first model ([leases.qnt](../spec/leases.qnt) and the modules above) covers `Leases`, `VmScope`, `RemoteVmProvider` and `serveVmProvider` for one student host process, honest or compromised, with leasing and disposing as the only requests. `npm run check:spec` simulates it against its safety and honest-host invariants, checks that it reaches its witnesses, and runs its scenario tests; TLC checks the small instances exhaustively: about 0.8 million states in 10 seconds with an honest host, 13.6 million in 5 minutes with a compromised one (on 24 cores). Ghost state must be kept small for this: a copy of the previous state, kept for properties of a step, made the honest instance three times larger, so such properties are checked during the step and leave a flag. Each of twelve seeded bugs makes the simulation fail (a disposal confirmed before the exit is reported, a disposal requested before the lease, a release before the scope drained, a closed channel ending VMs as `disposed`, a report of an unknown VM ignored, the host not disposing of its VMs when the channel closes, ...). Not covered yet: VM operations other than leasing and disposing, grader requests, `Slot`, the channel model, liveness, and inductive invariants. It found one gap, since fixed: a host lost, or in breach of the protocol, while the job had no VM there reached `RemoteVmProvider` but not `Leases`, so the job's `Cleanup` could still be `clean` (now `breachNotClean`). A first fix reported the loss when the channel closed; the model checks found that the job's release may finish before that, so `RemoteVmProvider.lose` reports it at once, and `HostProcess` records its process exiting as soon as it learns of it. Replay caught the code and the model out of sync after each change to the code, until the model followed.

### Phase 2: types and replay

- **Type generator:** a script that reads `quint compile --target json` (the spec with its inferred types) and writes Zod schemas and TypeScript types for each model's state and each action's nondeterministic picks. They are committed, so that `npm run check` needs no Quint, and CI regenerates them and fails if they changed.
- **Replay harness** (`node:test`, under `packages/core/test/` and `packages/node/test/`):
  - runs `quint run --mbt` with fixed seeds and reads the ITF traces;
  - dispatches each step to a driver typed as one handler per action of the model, so a new, renamed or changed action fails `tsc`;
  - plays the timers with `node:test`'s mock timers, and VMs with the fake runtime ([fake-runtime.ts](../packages/core/test/fake-runtime.ts));
  - after each step, lets the implementation run until no microtask is left, then compares its state, mapped to the model's, with the trace's.
- **Replay configurations,** each a different part played by real code:

  | Coordinator side         | Host side                                      | Channel                                        | Traces                 | Checks                                                       |
  | ------------------------ | ---------------------------------------------- | ---------------------------------------------- | ---------------------- | ------------------------------------------------------------ |
  | real                     | scripted                                       | in memory                                      | honest and compromised | the coordinator against any host                             |
  | scripted                 | real (`serveVmProvider` with the fake runtime) | in memory                                      | honest                 | the host's code when it isn't hijacked                       |
  | real                     | real                                           | in memory                                      | honest                 | both sides together                                          |
  | real                     | real, in a host process                        | real (pipes, frames)                           | honest                 | the same across a process boundary, in the integration tests |
  | scripted sender/receiver | —                                              | real (`frames.ts`, `ipc-channel.ts`, `rpc.ts`) | channel model          | the transport, with chunk boundaries chosen by the trace     |

- The mapping from implementation state to model state is the code that has to change with both; how small it can be is one of the results of this phase.

**Status.** The first configuration runs: [packages/core/test/replay/](../packages/core/test/replay/) replays the sampling plan of the `leases` model (2500 traces, honest and compromised) against the real `Leases`, `VmScope`, `RemoteVmProvider` and `RpcPeer` over a scripted channel (`npm run test:replay`, in about 20 seconds). The model's types are written by hand for now. Writing the driver showed two places where the model took a step that the code doesn't, both since fixed in the model: `Leases.close()` releases in the same macrotask that drains the scope, and a message over the bound ends the channel at once. Replay also showed that the model's outcome of a lease is the provider's: the caller may see the scope's `HostLostError` first. Of four bugs seeded into the code (a report of an unknown VM ignored, a closed channel always ending VMs as lost, a failed lease's VM not disposed of, an `unconfirmed` end not stopping the job), the replay catches each: the last in 40 of the plan's traces, where 2000 uniform ones had missed it.

Model types and implementation types are deliberately not the same: the model is abstract. What the generated types keep in sync is the driver and the mapping; differences in meaning show up as replay failures.

### Phase 3: decide

With the lease model checked and replayed, decide:

- whether the effort paid off (bugs found in the code or in our understanding, the cost of the invariant and the mapping);
- whether to restructure the lease and ownership code into pure step functions (`step(state, event) → [state, effects]`, one case per model action) with a thin shell for promises, signals and the channel, which would make the mapping nearly trivial;
- which of the later models to do, in what order.

### Later models

- **Process pool and teardown** ([process-pool.ts](../packages/node/src/process-pool.ts), [pool-job.ts](../packages/node/src/pool-job.ts), [uid-allocator.ts](../packages/node/src/uid-allocator.ts), [cgroup.ts](../packages/node/src/cgroup.ts)), over the environment's ghost state:
  - a uid is handed out only if no live process has it;
  - with `process` isolation, a role's next VM is leased only once the previous one's cgroup is removed;
  - after the pool failed, no host process starts;
  - an unconfirmed teardown never lets a job be graded again.
- **Test sessions and the grader protocol** ([test-session.ts](../packages/core/src/job/test-session.ts), [grade.ts](../packages/core/src/job/grade.ts), [run.ts](../packages/core/src/job/run.ts)):
  - each planned test is recorded exactly once;
  - an outcome the host decided overrides the grader's verdict;
  - a VM is reused only after an ending that allows it;
  - the maximum score doesn't depend on how far grading got.
- **Information flow between grader, coordinator and student:** with student-controlled state labelled in the model, nothing labelled reaches a verdict except through call replies, and with `process` isolation, nothing a test's student VM did reaches a later test's VM.
- **Trace checking of real runs:** the implementation logs its lifecycle events in the integration tests, and the logs are checked against the models, covering interleavings that only real processes produce.

## Risks

- **The models drift from the code.** Replay runs in CI (`npm run test:replay`), so a change that disagrees with a model fails there; the generated types catch changes of shape.
- **Quint depends on one company,** which is building a commercial product (Quint Studio) next to the open-source tools. The models export to TLA+ if needed, ITF is an open format, and our harness doesn't depend on Quint's libraries.
- **Tool bugs:** pinned versions, and results confirmed by a second backend (see [Tools](#tools)).
- **Replay covers only the traces replayed:** races in the promise code that no trace exercises stay possible. Trace checking of real runs narrows this.
- **The environment assumptions are assumptions:** the image smoke tests check the ones they can, and the rest are stated where the models use them.
