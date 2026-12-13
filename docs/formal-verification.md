# Formal verification

The lifecycle of leases, host processes, VMs and tests is subtle enough that reviews and tests alone don't convince us it is right, especially against a compromised host process or VM. So we model it in [Quint](https://github.com/quint-co/quint), check the models, and test that the TypeScript code follows them by replaying model traces against it. This document lists the tooling, how to work with it, the guidelines we learned building the first model, and what to verify next.

What this gives, and what it doesn't:

- **The models are checked:** simulated against their invariants, and small instances checked exhaustively with TLC. Proofs for any number of steps (inductive invariants) are still to come.
- **The code is tested against the models,** not proved: replay shows that the code agrees with the model on the traces it replays. The code between the modelled components (promise wiring, signals, channels) is exercised by replay, but not verified.
- **Environment assumptions are stated** (kernel, cgroups, `/proc`, seccomp), so that each property says what it rests on.

Not in scope: verifying the TypeScript itself (no usable prover exists for it), and modelling Wasm, the BEAM or Node internals.

## Tools

| Tool                                                        | Use                                                                                            | License    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------- |
| Quint (`@informalsystems/quint`, pinned dev dep.)           | Specification language, type checker, `quint test`, simulator, `quint run --mbt` traces        | Apache-2.0 |
| TLC (`quint verify --backend tlc`, needs Java)              | Exhaustive checking of small instances; liveness under fairness                                | MIT        |
| [Apalache](https://github.com/apalache-mc/apalache)         | Inductive invariants for fixed constants (not used yet)                                        | Apache-2.0 |
| [Veil](https://github.com/verse-lab/veil) on Lean 4         | Its Lean embedding of Quint: M and O proved for any size (`parts.mjs`)                         | Apache-2.0 |
| [spec/mbt.mjs](../spec/mbt.mjs)                             | Generates each simulated instance's weighted step, samples its traces, measures their coverage | Apache-2.0 |
| [spec/check.mjs](../spec/check.mjs)                         | `npm run check:spec`: type checks, scenario tests, invariants, coverage and witnesses          | Apache-2.0 |
| [packages/core/test/replay/](../packages/core/test/replay/) | `npm run test:replay`: replays model traces against the code                                   | Apache-2.0 |

**Why Quint over plain TLA+:** it is typed, its simulator runs from npm without Java, and `quint run --mbt` traces name each action taken and its nondeterministic picks, which replay needs. TLA+ is more mature, and `quint compile --target tlaplus` keeps it within reach should Quint stall.

**Why our own replay harness:** the official replay library, `quint-connect`, is Rust only, and its TypeScript port depends on Effect and Vitest, with a single maintainer. What we need is small: sample traces, decode ITF, dispatch on `mbt::actionTaken`, compare states.

**Known tool issues and quirks** (Quint 0.35.0):

- The backends disagree in a few open cases ([#2070](https://github.com/quint-co/quint/issues/2070), [#2072](https://github.com/quint-co/quint/issues/2072), [#2073](https://github.com/quint-co/quint/issues/2073), [#2074](https://github.com/quint-co/quint/issues/2074)), and the Veil backend can report `[ok]` wrongly ([#2096](https://github.com/quint-co/quint/issues/2096)). Pin versions, and confirm a "no violation" with a second backend before relying on it.
- Bounded model checking with Apalache doesn't finish at the depths where anything happens (a lease alone takes some six steps); use TLC on small instances instead.
- `quint compile` exits before it has written all its output to a pipe: use `--out`, and discard its stdout, which it prints anyway.
- A module can't pass on an import whose constants it set (`export` of an instance fails at run time): instantiate a model with its constants where it is used.
- The simulator retries an action's nondeterministic picks until the action is enabled, so a coin toss inside an action doesn't make it rarer; listing an action several times in `any` does.
- `quint run` keeps the traces it writes in memory: sample a few thousand at a time.
- `quint verify --backend tlc` runs TLC with `-deadlock`, which turns its deadlock check off: state the absence of dead ends as a temporal property, `always(enabled(step))`, with a stuttering action for the states where a model is meant to stop.
- `x' = a or b` parses as `(x' = a) or b`: write `x' = (a or b)`.
- In the TLA+ that Quint generates, a definition clashes with a local `val` of the same name in an imported module (`done` in `host.qnt`'s `settleRec`): TLC refuses the module.

## Running the checks

```sh
npm run check:spec                  # type checks, scenario tests, invariants, coverage, witnesses (about 30 s)
npm run check:spec -- --estimate    # also: what the sampling plan misses of a ten times larger sample
npm run test:replay                 # replays the sampling plans' traces against the code, end to end and core by core (about 30 s)
npm run test:mutants                # seeds each bug of mutants.json into the code; the replays must fail (about 4 min)
npm run check:spec-mutants          # seeds each bug of spec/mutants.json into the models; check:spec must fail (about 2 min)
npm run check:obligations           # derives the obligations of verifying by parts, checks them with TLC, and seeds bugs (about 3 min; needs Java)
npx quint verify spec/leases_instances.qnt --main=leases_honest --backend=tlc --invariant=allInvariants
npx quint verify spec/leases_instances.qnt --main=leases_compromised --backend=tlc --invariant=allInvariants
```

`npm run check` runs none of these: they need Quint, take longer, and matter when a model or the code it models changes. CI runs `check:spec`, `check:spec-mutants`, `test:replay` and `test:mutants` in a job of their own ("Formal models"), which needs no TypeScript build: tests run the code from source.

## Layout

| File                                                                                                                                                                             | Contents                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [vm.qnt](../spec/vm.qnt), [wire.qnt](../spec/wire.qnt), [messages.qnt](../spec/messages.qnt)                                                                                     | Shared vocabulary: how a VM ends; the messages between coordinator and host; the messages between the coordinator's cores                                                                                                                                                                                                                                 |
| [job_vms.qnt](../spec/job_vms.qnt), [host_session.qnt](../spec/host_session.qnt), [host.qnt](../spec/host.qnt)                                                                   | Components, one function per message their cores receive: `JobVms` and `HostSession`; the host's `HostServer`                                                                                                                                                                                                                                             |
| [leases.qnt](../spec/leases.qnt)                                                                                                                                                 | A system: its state variables, its actions as the outside events the cores' shells post, the mailbox they drain, and a compromised host                                                                                                                                                                                                                   |
| [leases_props.qnt](../spec/leases_props.qnt), [leases_test.qnt](../spec/leases_test.qnt)                                                                                         | Its invariants and witnesses; its scenarios, run by `quint test`                                                                                                                                                                                                                                                                                          |
| [leases_instances.qnt](../spec/leases_instances.qnt)                                                                                                                             | The small instances TLC checks                                                                                                                                                                                                                                                                                                                            |
| [leases_sim.json](../spec/leases_sim.json)                                                                                                                                       | The simulated instance: constants, weights, sampling plan, witnesses, values it can't reach                                                                                                                                                                                                                                                               |
| [system.json](../spec/system.json), [compose.mjs](../spec/compose.mjs), [generate.mjs](../spec/generate.mjs), [obligations.mjs](../spec/obligations.mjs)                         | Verifying by parts: the manifest of the system, its coverage check, the generator of its obligations (concrete and abstract), and their runner (`check:obligations`)                                                                                                                                                                                      |
| [host.qnt](../spec/host.qnt) (as an indexed component), [honest_host.qnt](../spec/honest_host.qnt), [to_host.qnt](../spec/to_host.qnt), [host_props.qnt](../spec/host_props.qnt) | `HostServer`'s steps per VM and global; the honest host's contract; what the coordinator sends a host (the host's environment assumption); the host's local properties and witnesses                                                                                                                                                                      |
| [coordinator_stand_in.qnt](../spec/coordinator_stand_in.qnt), [host_port.qnt](../spec/host_port.qnt)                                                                             | A stand-in for `HostSession`'s contract on its port to the host; an observer of the channel to the host (system properties)                                                                                                                                                                                                                               |
| [parts-mutants.json](../spec/parts-mutants.json), [circular.json](../spec/circular.json), [circular.qnt](../spec/circular.qnt)                                                   | Bugs seeded into the parts, each with the obligation that must catch it; the circular progress example, which must fail                                                                                                                                                                                                                                   |
| `spec/generated/`                                                                                                                                                                | The simulated instances' modules, generated by `mbt.mjs` (git ignores them)                                                                                                                                                                                                                                                                               |
| [packages/core/test/replay/](../packages/core/test/replay/)                                                                                                                      | The replay: trace decoding, the model's types, the end-to-end replay (`leases.test.ts`: what is compared in `leases-observed.ts`, and the observation layer that drives and reads the code in `coordinator.ts`), the core replay (`cores.test.ts`), the model's host messages on the wire (`wire.ts`), and the bugs seeded into the code (`mutants.json`) |

## Modelling

- **Each host process is honest or compromised.** An honest host runs our code: its steps model the serving side ([serve.ts](../packages/core/src/remote/serve.ts), [host-process.ts](../packages/node/src/host-process.ts)), and its VMs may still crash, time out or exceed their limits, as student code makes them. A compromised host, taken over by a sandbox escape, is an explicit adversary: it may send anything the channel carries, about any VM id, in any order, or close the channel. Graders are trusted but may fail.
- **Two kinds of properties.** _Safety against any host_ must hold whatever a compromised host does, so it holds with an honest one too. _Correctness with an honest host_ is what the system must achieve when nothing is compromised: that an honest host is never taken for lost, that a VM's end as the coordinator records it is how it ended. Without the second kind, a coordinator that distrusts everything, and grades nothing, would satisfy the models.
- **The channel is modelled abstractly,** as two FIFO queues: closing one end stops it reading, and what it sent is still delivered. A separate channel model is to check that the transport ([rpc.ts](../packages/core/src/rpc.ts), [frames.ts](../packages/node/src/frames.ts), [ipc-channel.ts](../packages/node/src/ipc-channel.ts)) provides this over a byte stream.
- **Fairness only for what we control.** Liveness against any host assumes fairness of the coordinator and its timers only; correctness with an honest host may also assume the host is fair and timely. A timer that only a slow host lets run out (the dispose bound, the heartbeat) is not taken with an honest host.
- **Each action is one outside event** (a message received, a timer, a step of the calling code), posted to the coordinator's mailbox and processed with every message it causes, in order, as `Mailbox` does (`postAll` in [leases.qnt](../spec/leases.qnt)): the model's step is the code's, not an order the event loop picks. The honest host's actions are still macrotasks with their microtasks, until its model is replayed against `HostServer` too.
- **The environment is ghost state.** What the coordinator can't see, such as the live OS processes with their uid and cgroup, is a state variable that adversary actions change. The coordinator learns of it only through observations, each backed by a stated assumption:

  | Observation                                     | Assumption it rests on                                                                        | Backed by                                   |
  | ----------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------- |
  | A cgroup was removed                            | Removing a cgroup succeeds only if it is empty: no live process was in it                     | Kernel cgroup v2 semantics                  |
  | The `/proc` scan passed                         | A scan that passes the mount and `hidepid` checks sees every live process                     | `/proc` checks in the uid allocator         |
  | No process has uid _u_                          | Only a process of uid _u_, or a privileged one, creates a process of uid _u_                  | Kernel credentials; no `CAP_SETUID` for VMs |
  | A host process runs under `sandbox-exec`        | It creates threads only, no processes, IPC objects or files                                   | seccomp and Landlock; `npm run test:image`  |
  | A host's main thread says a VM's worker stopped | Trusted for scheduling only: if false, properties about turns may fail, but never a verdict's | Design decision                             |

## Verifying the system by parts

One model of every state machine together doesn't scale: a composed `leases` model with hosts per VM took up to 15 minutes per TLC instance on 24 cores, and each extension multiplies that. Checking a few state machines together instead proves nothing about the interactions left out. This section sets out how the system is verified from its parts: the proof rule, what is checked to meet each of its hypotheses, and what it leaves unproven. It is step 2 of the _Plan_, implemented for `HostServer` and `HostSession` so far (see _Status_).

### The proof rule

Abadi and Lamport's Decomposition Theorem ([_Conjoining specifications_](https://lamport.azurewebsites.net/pubs/abadi-conjoining.pdf), 1995, Theorem 1; Theorem 3 for open systems), stated for our parts. For each component `i`: `Cᵢ` is its model, `Aᵢ` its contract, and `Eᵢ` its **environment assumption**: what it relies on about the messages reaching it, over its own ports only. `C(F)` is the safety part (closure) of `F`. If, for each `i`,

1. `C(A₁) ∧ … ∧ C(Aₙ) ⇒ Eᵢ`: the contracts' safety parts, composed, meet each component's assumption;
2. (a) `C(Eᵢ)₊ᵥ ∧ C(Cᵢ) ⇒ C(Aᵢ)`: a component never breaks its contract before, or in the same step as, its environment breaks its assumption; (b) `Eᵢ ∧ Cᵢ ⇒ Aᵢ`: given its assumption, the component meets its contract, progress included;

then `C₁ ∧ … ∧ Cₙ ⇒ A₁ ∧ … ∧ Aₙ`, and every property of the composed contracts holds of the composed models. Its conditions, and how we meet them:

- **The `Eᵢ` must be safety properties:** hypothesis 1 derives them from safety parts only. So no component may assume its neighbours' progress. Where a component's progress depends on a neighbour's, its contract says so as an implication: `HostSession`'s promises "if the host answers each request, each lease asked is answered", not "each lease asked is answered" under an assumption that the host answers. The implication is checked in 2(b) like any other progress guarantee, and discharged at the top (see _System properties_), where the neighbour's own guarantee is a conjunct. This is what keeps circular reliance on progress sound: of two components that each send once the other has sent, each meets its contract `◇y ⇒ ◇x` and `◇x ⇒ ◇y`, and the check of the system's progress on the contracts fails, as it should, since nothing in them makes either happen.
- **No step is both the component's and its environment's:** then the step that first breaks `Eᵢ` is the environment's, which changes nothing `Aᵢ` reads, so `Aᵢ`'s safety holds through it, and 2(a) follows from checking `C(Eᵢ) ∧ C(Cᵢ) ⇒ C(Aᵢ)`. Lamport gets this from disjoint variables ([_Composition: A Way to Make Proofs Harder_](https://lamport.azurewebsites.net/pubs/lamport-composition.pdf), 1997, §6.2), which would split each queue into what its sender sent and how much its receiver read. Our encoding gets it directly: each action is one party's, the environment's only appends to a queue, and `Aᵢ` reads only the component's steps (the messages it reads and sends). So queues stay queues.
- **Internal variables:** contracts may have state the components don't (pending requests, say); refinement is checked through a mapping from the component's state, with history variables where needed. A contract that resolves a choice earlier than its component would need a prophecy variable (Abadi and Lamport, _The existence of refinement mappings_, 1991); rewrite it to choose late instead.

### Components, composition and contracts

- **A component** is a state machine as the code has it (`StateMachine.receive`): a step takes one input (a message, or an outside event: a call of the API, a timer, a message from a channel) and yields the next state and a list of outputs. In Quint, a module of pure functions: its initial states, and `steps(s, m)`, the set of possible next states and outputs (one for our code; more where a model abstracts). A refusal (`Leases.lease` after `close()`) is an output, not a missing step.
- **Composition** is by links, FIFO queues from one part's output port to another's input port, and nothing else (see _The manifest_): a component in a mailbox reads its links in any order, and outside events don't wait for the mailbox to drain. This allows more than the code does, which is sound; a property that fails only because of it points at where run to completion matters.
- **A contract** is a component in the same form, usually far smaller: its state is what others may rely on. Where that state is a function of the messages crossing its ports, as the honest host's is, the contract is its own refinement mapping: R runs it as a monitor of the component's steps, fed the message each reads and those it sends, and checks it allows them. As a generator, in A and S, it sends one message per step, so a step of the component with several outputs maps to as many contract steps, with nothing else in between; every state of the component's composition then maps to one of the contracts'. Its progress is weak fairness of some of its own steps, each persistent (once enabled, enabled until taken) and visible in its state (`pending_k`, `done_k`), so that it is `pending_k ~> done_k`; or such a leads-to under an antecedent about its ports, as above. A component may have several contracts, coarse and fine, each with its own obligations.
- **An environment assumption** `Eᵢ` is a safety monitor of a component's ports: a small state machine that reads the messages crossing them and says which may come next. These are the port contracts. Restricting `Eᵢ` to a component's interface need not lose anything: in Namjoshi and Trefler's model (synchronous composition), auxiliary assertions over the interface suffice to prove every property that holds ([_On the completeness of compositional reasoning methods_](https://kedar-namjoshi.github.io/papers/Namjoshi-Trefler-TOCL-2010.pdf), 2010, Theorem 4.2).
- **Outside assumptions** cover what we don't verify (the host process exits once killed, the channel's transport until the channel model, a compromised host sends any message within the channel's bounds): they are contracts no component refines, listed in the trusted base. Their progress may be assumed at the top (Theorem 3's outer environment `E`).

### Obligations

| Obligation          | Hypothesis              | Checked on                                                                      | Checked as                                                                                                                                                             |
| ------------------- | ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R refinement        | 2(b), safety part; 2(a) | `Cᵢ` with an environment that sends any message `Eᵢ` allows, at any step it may | invariants: each step of `Cᵢ` maps to a step of `Aᵢ` (initial states to initial states, same input and outputs); `Cᵢ` has a step for each input `Aᵢ` has one for       |
| P progress          | 2(b), liveness part     | the same, with only `Cᵢ`'s own fairness (its timers)                            | temporal properties: each leads-to of `Aᵢ`, through the mapping                                                                                                        |
| A assumptions       | 1                       | the contracts' safety parts composed (no fairness)                              | each `Eᵢ`'s monitor never refuses a message sent                                                                                                                       |
| S system properties | Theorem 3 (2b)          | the same composition                                                            | invariants over messages and contract states; temporal properties of the form (outside assumptions' progress ∧ each contract's progress guarantee) ⇒ the property      |
| V non-vacuity       |                         | the same composition, and each `Cᵢ`'s                                           | the antecedents of S's and P's implications hold on some fair behaviour (TLC finds a witness for their negation), and no composition deadlocks where the code wouldn't |
| L local properties  |                         | `Cᵢ` with its environment, as for R                                             | invariants and temporal properties of `Cᵢ`'s own state                                                                                                                 |

S and A are checked on compositions of contracts, which are small; R, P and L on one model and a monitor, never on two models together.

### What the literature says about checking less

- **Partial compositions are sound,** by weakening: if some of the contracts already imply `Eᵢ` (hypothesis 1) or a system property (S), all of them do. A check may compose only the contracts a property speaks of, leaving the rest unconstrained, provided the encoding is a conjunction: omitted parts are free (chaos at their ports), no fairness applies to the composition as a whole (only to each contract's own steps), and no tool setting drops dead ends (behaviours where an assumption leaves no next step; Agarwal et al., [_Compositional Reasoning Gotchas in Practice_](https://www.cs.utexas.edu/~hunt/FMCAD/FMCAD15/papers/paper59.pdf), 2015, show this making a failing safety check pass). Progress that needs an omitted contract fails, which is safe.
- **Port contracts are the `Eᵢ`,** standard and, restricted to safety, sound under the conditions above.
- **Assuming neighbours' progress** (temporal port contracts) needs a different rule: McMillan's (_Circular compositional reasoning about liveness_, 1999), with an acyclic order of the properties, or Namjoshi and Trefler's rule C3. Both are sound for liveness, but practice reports them easy to misapply: assuming each other's progress, a master and a slave of an AXI4 bus each passed their liveness check in isolation and deadlocked together (Agarwal et al., 2015). Conditional progress guarantees make them unnecessary here; use them only if a component's progress can't be stated so.
- **Precedents:** checking each module against abstractions of the others in TLA+ with TLC, by lock-step refinement, reduced Raft's checking cost by up to about 300 times (Gu et al., [_Compositional Model Checking of Consensus Protocols Specified in TLA+ via Interaction-Preserving Abstraction_](https://arxiv.org/abs/2202.11385), 2022; safety only). Ivy checks each isolate assuming the others' guarantees in the strict past only, which is 2(a) (McMillan and Padon, 2020; safety only). Abadi and Lamport note that decomposing a proof pays only when the computer does the work, by model checking the parts (Lamport, 1997, §6.4): our case.
- **Decomposing alone rarely pays:** evaluating assume-guarantee reasoning with assumptions generated automatically, Cobleigh, Avrunin and Clarke ([_Breaking up is hard to do_](https://doi.org/10.1145/1348250.1348253), 2008) found it verified properties of only slightly larger systems than checking them whole, and only in a few cases. Our first measurement agrees: `HostSession` against loose assumptions has more states than the whole composed model (see _Status_). The gain has to come from two sources: assumptions as tight as the neighbours' contracts can guarantee (each tightening is an obligation A checks of the neighbour, so a contract's strictness is chosen for what its neighbours need), and reductions over indices such as leases.
- **Reductions over indices:**
  - _Data independence_ (Wolper, 1986; Lazić, 1999; summarised by Lowe, [_On data independence_](https://www.cs.ox.ac.uk/people/gavin.lowe/Papers/dataindependence.pdf), 2024): a system that only stores values of a type, and compares them for equality, satisfies a property for every size of the type once it does for a threshold size. The threshold grows with how many values the system holds at once, and a session holds every lease's: for it, data independence alone justifies no smaller instance.
  - _Temporal case splitting and data type reduction_ (McMillan, [_Verification of infinite state systems by compositional model checking_](https://doi.org/10.1007/3-540-48153-2_17), 1999): to prove a property about lease `i`, keep `i` concrete and stand for every other lease by one abstract value, which compares as unknown to another; sound as an abstract interpretation when the type is only compared for equality and used as an index (scalarsets, enforced by type checking), and symmetry then covers every `i` with one case.
  - _Parameter abstraction with guard strengthening_ (the CMP method: Chou, Mannava and Park, [FMCAD 2004](https://doi.org/10.1007/978-3-540-30494-4_27); proved sound by Krstić, 2005): keep a few indices concrete, replace the rest by one abstract index whose steps over-approximate theirs, and strengthen its guards by noninterference lemmas, themselves checked on the abstraction.
  - _Cutoffs_ (Emerson and Kahlon, [_Reducing model checking of the many to the few_](https://doi.org/10.1007/10721959_19), 2000) and _environment abstraction_ (Clarke, Talupur and Veith, VMCAI 2006): for families of identical processes; leases are entries of one state machine, not processes, so case splitting is the closer fit.

  Each of these changes the model checked (an abstract value, an abstract index), so a smaller instance is sound only through a theorem about that change, applied mechanically, never by writing the abstraction by hand. They need lease ids of a type used only by equality and as an index: in Quint, an uninterpreted type (`type LEASE`), which the type checker enforces as SMV enforces scalarsets. Our models use integer ids with arithmetic and order (`nextId`, `id < nextId`), which they don't need.

- **Not pursued:** learning the `Eᵢ` automatically (Cobleigh, Giannakopoulou and Păsăreanu, 2003; Farzan et al., 2008 for liveness): worth it only if writing them by hand proves the bottleneck.

### Mechanisation

Two pipelines coexist until the switch-over in the _Plan_. The sections below describe the concrete and abstract one, [parts.mjs](../spec/parts.mjs) with its manifest [parts.json](../spec/parts.json), which so far checks the components' refinements, the assumptions' and observers' mappings, and A and S on compositions of abstract parts. The indexed one, described here, still runs P, L and the rest.

The obligations are derived, not listed: [compose.mjs](../spec/compose.mjs) reads a manifest of the system, [system.json](../spec/system.json) (see _The manifest_), refuses it unless it covers the system, generates Quint modules for the obligations into `spec/generated/parts/` (not committed), and lists the checks to run on them: TLC's on compositions of per-lease parts, Apalache's for each component's abstraction (see _Abstractions_). `check:obligations` ([obligations.mjs](../spec/obligations.mjs)) runs them (`--no-sim` leaves out Apalache's); with `--changed=<git ref>`, only those that read a model changed since then, through the imports of their modules (all of them when the generator, the runner, a manifest or the seeded bugs changed), which is what CI is to run on each push.

- **Coverage, not discipline:** the manifest is refused if any `.qnt` file is in no part and not listed (vocabulary, legacy, or a check of the method); if a class of the code that implements a state machine (`Core` in [mailbox.ts](../packages/core/src/mailbox.ts)) is modelled by no component and not listed as unmodelled; if a component refines no contract, or an input port of it has no assumption; if a contract is neither refined by a component nor declared an outside assumption; if a port of a contract is unlinked, or linked twice; or if a part has a key the generator doesn't know. A missing obligation can't show up as a failing check, so coverage is what makes the list complete: each obligation follows from the theorem's hypotheses for each part the manifest must declare.
- **Dead ends are reported:** every generated module states `always(enabled(step))`, with a stuttering step only where every part may stop.
- **Seeded bugs** ([parts-mutants.json](../spec/parts-mutants.json)) show that each obligation catches what it should. Each must fail the check it names. They test the method, not the system, so `check:obligations` only makes sure each one's text is still there, once, and `check:obligation-mutants` runs them: each bug only against the check it names, the symbolic ones in parallel; with `--changed=<git ref>`, only those a change since then may affect. The circular progress example ([circular.json](../spec/circular.json)) is generated like the system, and its progress and dead-end checks must fail.

### Parts are state machines

Every part is a Quint module of pure functions, found by name; the framework interprets no message, and no state. A step is never a set of results: it is a function of what it reads or picks, under a guard, so that a check quantifies over small picks, not over sets of whole states (which made Apalache ten times slower).

- `init`: its initial state.
- **Reading** a message `m` on input port `<port>`: `receive_<port>(s, m)`, the result `{ s, out }` (the new state, and `out`, a record with a list of the messages it sends on each output port); and, for a part that may refuse a message (a monitor), `accepts_<port>(s, m)`.
- **Sending** a message `m` on output port `<port>`, for a part whose sends are its own choice (a contract): `may_<port>(s, m)`, and `send_<port>(s, m)`, its state then; `label_<port>(s, m)`, the send's fairness label.
- **Its own steps** (an event, a timer): `picks(s)`, a small set of what a step may depend on (a VM's id, an event, an outcome); `can(s, p)`; `step(s, p)`, the result; `label(p)`, its fairness label.
- `FAIR`: the labels that are weakly fair (if steps with such a label stay enabled, one is taken).
- `final(s)`: whether it may stop here.
- An observer instead has `sent_<link>(s, m)` and `read_<link>(s, m)`, its new state when `m` is sent into a link it taps, and read from it.

A part is used **as a generator** (its steps run as they are; a contract sends any message of the port's abstract type it may) or **as a monitor** (it reads what the part it monitors reads, and accepts each message that part sends if it may send it, its state becoming `send_<port>`'s).

### Concrete and abstract

**The concrete system** is the components, and concrete stand-ins for what is outside (the job, the pool, a host, honest or compromised), composed by links, FIFO queues of concrete messages: what the code does, lease ids and all. Its assumptions and its properties are stated over it, as monitors and observers of concrete messages. MBT samples it. It can't be explored, as a state holds every lease.

**An abstraction** is a family of abstract parts that compose with one another, and with nothing else:

- a **view type** `V`: what one look at the system follows (a lease, a host and a lease, or nothing);
- for each link it covers, an **abstract message type**, and `α(m, v)`, the abstract messages a concrete message is to view `v`: a list of at most one, empty where it means nothing to `v`;
- a **contract** for each component it covers, an **outside contract** for each stand-in, and the **abstract counterparts** of the assumptions and observers it covers, all over its abstract messages.

A and S compose an abstraction's parts, and TLC explores them. Different abstractions may abstract the same link differently; they never meet, so adding one adds only its own checks.

**Mappings, each checked of one part, one step at a time.** Apalache checks them for a symbolic view `v`, from every state of the part's types, not only reachable ones:

- **A component refines its contract (R).** The component's `f(s, v)` maps its state onto its contract's. From every state where the component's invariants hold, for every input its assumptions allow: the contract, at `f(s, v)`, reads `α(m, v)` and accepts `α` of each output in turn, ending at `f(s′, v)`; a step of the component's own maps likewise, or is a stutter of the contract if nothing it sends means something to `v`. Initial states map onto initial states.
- **A property means what it should.** An observer's concrete property is `P(o) = ∀v. Q(o, v)`; its abstract counterpart has `h(o, v)` and `P′`. The abstract observer follows the concrete one (each concrete step maps through `α` and `h` onto an abstract step), and `P′(h(o, v)) ⇒ Q(o, v)`. So `□P′` on the abstract composition gives `□P` concretely. This implication is also the guard against an abstraction that makes a property trivial: if `α` or `h` loses what `Q` depends on, it fails.
- **An assumption means what it should,** in the same way: the abstract assumption follows the concrete one, and accepting `α(m, v)` for every view implies accepting `m`. So A, which proves the abstract assumption on the abstract composition, proves the concrete one, on which the component's refinement relied.
- **A component's invariants** are concrete, over its state and its assumptions', and stated per view: `Inv(s, v)`, what must hold of what is shared and of `v`'s part. They hold initially, and every input its assumptions allow and every step of its own keeps them: assuming `Inv(s, w)` before a step, of every view `w` made of the integers in the states, the message and `v`, the check proves `Inv(s′, v)` of the symbolic view alone, which, `v` being any, gives every view after it. (Apalache can't assume it of every integer; assuming fewer instances is sound, and a proof that needs another fails rather than passing.) Proving them of every record after each step instead, as one global invariant, cost Apalache half again as much. Assumptions and observers may declare invariants in the same way.

**The theorem.** If every component refines its contract in an abstraction, and its links' messages are abstracted alike at both ends (by construction: `α` is the link's), then every behaviour of the concrete system maps, for every view, onto a behaviour of the abstract composition; with the properties' and assumptions' implications, what A and S prove of an abstraction holds of the concrete system.

Contracts need no counterpart: they are proof devices between components and properties, so what they mean never has to match anything concrete. Witnesses, checked abstractly, show only that something is reachable in the abstraction; MBT shows it of the concrete system, where a sampled trace reaches it. Progress through a mapping (P, and the progress of S) is still open: it needs a ranking argument, or exploring something finite.

Apalache checks the mappings symbolically: every integer, in a state or a message, is any integer, so that no value is special (none is the largest id, or the only one), and only sizes are bounded: each set, list and map holds up to the abstraction's `size` entries before the step. Two (the view's own and another's) is a bound, not a theorem: no cutoff argument shows it enough. A view's abstract state stands for one id among unboundedly many, while the concrete state the check starts from compares at most two for equality, so a fault that needs a third id present goes unseen. A view is any integer `isView` holds of: a negative id names no lease or VM, and each `α` sends what is about one to every view. With integers in a range of three instead, `nextId` could be at most 1, so no check started from two VMs, and a session reporting one VM's lease as another's passed; it now fails. Integers that are elements of a set or keys of a map are picked distinct and in increasing order, which loses nothing and spares the solver the permutations.

**For any size, in Lean.** M and O are proved in Lean; R, whose components' steps fold over lists in their states, still with Apalache, within `size`, until it is proved there too. Quint's Lean embedding (`quint_library`, which its Veil backend installs) declares the parts' definitions as Lean functions: a sum type an inductive type, a list a Lean list, a fold `List.foldl`. Each goal becomes a pure function of its arguments, and each hypothesis about every view one of the arguments and a view; the theorem quantifies over all of them, every view included, with no bound on any size. [Parts.lean](../spec/Parts.lean) proves a goal generically: it unfolds every definition, splits the messages and records still mentioned, instantiates the hypotheses of every view at each integer in sight, splits what is left, and closes it with `grind`. A goal that needs induction gets a proof by hand in `spec/proofs/<module>.lean`, which the generator puts after the definitions; so far, only `O_sent_sessionToJob` of the job port, whose batch of failed requests is a list of any length. A theorem counts only if it rests on Lean's own axioms (`#print axioms`). Veil's SMT encoding, the other way to prove for any size, can't fold a list whose length the expression doesn't bound, nor fold with a step that matches on a sum, as every part's outputs do.

### The manifest

A manifest ([system.json](../spec/system.json), or [circular.json](../spec/circular.json) for the check of the method) is a JSON object of structure only: every function it refers to is found by name in a part's module.

| Key            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modules`      | `vocabulary` (imported by every generated module), `legacy` (the composed model, until it is retired) and `method` (checks of the method)                                                                                                                                                                                                                                                                                                                      |
| `unmodelled`   | The classes of the code's state machines that no component models yet                                                                                                                                                                                                                                                                                                                                                                                          |
| `components`   | Name to `{ module, code, invariants }`: its concrete model; the class that implements it; names of its invariants (in system.json, until the switch-over, also `assumes`: input port to its assumption)                                                                                                                                                                                                                                                        |
| `standIns`     | Name to `{ module }`: concrete models of what is outside                                                                                                                                                                                                                                                                                                                                                                                                       |
| `assumptions`  | Name to `{ module }`: a concrete monitor of a link, with `accepts_<port>` and `receive_<port>` of the reader's port                                                                                                                                                                                                                                                                                                                                            |
| `observers`    | Name to `{ module, taps, invariants, progress, witnesses }`: a concrete observer of links                                                                                                                                                                                                                                                                                                                                                                      |
| `links`        | Name to `{ from: "Part.port", to: "Part.port", assumes }`, between components and stand-ins; `assumes`, the assumption on what crosses it, which its reader relies on and its writer must keep                                                                                                                                                                                                                                                                 |
| `abstractions` | Name to `{ view, isView, size, links, parts }`: `view`, the view's type; `isView`, the predicate of what is a view; `size`, the most entries of a collection in a state the checks start from; `links`, link to the name of its `α`; `parts`, each component, stand-in, assumption and observer it covers to `{ module, mapping }`, its abstract counterpart (a contract, an outside contract, an abstract assumption or observer) and the name of its mapping |
| `expect`       | Check name to `violation`: checks that must fail (the check of the method)                                                                                                                                                                                                                                                                                                                                                                                     |

**A link** is a FIFO queue: the sender appends, the receiver reads its head. That is all the framework composes with. What looks like more is modelled in the parts:

- **The end of a stream** (a channel closing) is a message like any other, the last on its link: the sender's contract says when it may send it, and that nothing follows; the receiver decides what reading it does, and a component that no longer needs a port ignores what it reads there.
- **A mailbox** is a link per sender and receiver: a receiver reads its links in any order, which includes the mailbox's one FIFO order, and more. Nor does an outside event wait for the mailbox to drain: run to completion is not assumed, so the contracts composed allow more than the code does, which is sound. A component's posts to itself are its own: a queue in its state, read by a fair step of its own.
- **Several leases in one message** (the requests that fail together) is a message whose payload lists them, as the code's does; each abstraction's `α` gives what it is to a view.

**What the manifest leaves out, and why** (the manifest itself is formal input only; reasons go here):

- **Unmodelled:** `JobVms` is in the composed model only, until step 2 of the _Plan_ makes it a component; `Pool` isn't modelled yet (see _Next_).
- **Stand-ins:** the job and the pool, toward a session, until they are components; `X` and `Y` of [circular.json](../spec/circular.json) are the check of the method.

### What is generated

[generate.mjs](../spec/generate.mjs) writes, per abstraction, compositions of its parts for TLC, and, per part, its mapping's checks for Apalache:

- **`R_<component>_<abstraction>`,** for Apalache: the component's refinement of its contract, and its invariants' induction.
- **`M_<part>_<abstraction>`,** for Apalache: an assumption's or observer's abstract counterpart follows it, and implies it.
- **`S_<abstraction>_<contracts>`,** for TLC, per composition some check needs (see _Compositions per check_): its contracts, the links between them as queues, the assumptions and observers it checks. Steps: a contract reads a queue's head, or takes a step of its own; a free source delivers. Checks: `A:<link>` (the assumption accepts every message sent into its link), `S:<observer>` (its invariants), `S:<observer>:progress`, `V:…:noDeadEnd`, `V:…:fairness` (where some label is fair), and the witnesses.

**Compositions per check.** A and S compose contracts, but each check composes only what it needs: an assumption, the contract sending into its link, and the contract it observes, if it observes one (its component's); an observer, the contracts sending into the links it taps, and those reading the links it taps on reading. Checks that need the same contracts share a module. A link between two contracts of a composition is a queue; one from a contract left out is a _free source_, delivering what its reader's assumption may send (if a component reads it; any abstract message of its type otherwise), at any time, straight to the reader, and not fair; one to a contract left out takes what is sent, through the monitors and taps on it. This is sound: what the contracts left out may send is among what the free source does, as long as every assumption held, which is the usual circular argument for safety (in the real system, the first message that breaks an assumption follows only messages that kept all of them, which the free sources can send; and `A` checks each assumption against its real sender, in a composition of its own); a monitor judges at sending what it would at reading, the link being FIFO and its reader observing nothing of its sender; and free sources take no fair steps, so progress never rests on them. A property spanning a chain of contracts composes along it.

### What this proves, and what it doesn't

- **Proved:** every property in S and L holds of the composition of the models, as wired in the manifest, for every lease (by _Abstractions_), within the bounds `Sim` is checked in until it is proved with Veil. TLC explores every reachable state of the abstract instances, so this holds for runs of any length, but only within the bounds the models set themselves (one forged message in flight, ...). When the composition of the contracts outgrows TLC, a group of contracts is given a contract of its own, which the group must refine (the same rule, one level up).
- **Not proved:**
  - **Larger bounds** than the models set: that needs inductive invariants (_Next_).
  - **That the code is its model:** replay tests this on sampled traces; trace checking of real runs is in _Next_.
  - **The trusted base:** the outside assumptions; `Mailbox` and the event loop's FIFO order of macrotasks; the translation from Quint to TLA+, and TLC.

## Guidelines

These come from building the `leases` model, and are what a new model should follow.

### Structuring a model

- **Never compose every state machine into one model:** verify them by parts, as _Verifying the system by parts_ sets out.
- **Model a trusted caller's mistake as refused.** Untrusted inputs (a compromised host) are modelled in full. A trusted caller's mistake (leasing after `close()`) is made a refusal in the code, and modelled as an action that changes nothing but the refusal the caller sees: it adds no states, and replay drives it, so the code's refusal is checked and a seeded bug that drops it is caught. Don't model what accepting the mistake would lead to.
- **Split it as the code is.** A component is a module of pure functions, one per method or event handler and named after it, each returning the component's next state and the messages it sends. Component modules have no constants and no state variables; a system module holds the state and wires the components' functions into actions; properties, scenario tests and instances are modules of their own. Shared vocabulary (`vm`, `wire`, `rpc`) is reused, not copied.
- **Bounds are constants,** set only where a model is instantiated: in the instances TLC checks, and in the simulated instance's JSON.
- **`step` is `any` over named actions without parameters,** each picking its own nondeterministic values (`action cGiveUp = { nondet id = IDS.oneOf() cGiveUpOf(id) }`). The parameterized version (`cGiveUpOf`) is what scenario tests call; the named one is what traces record and the sampling plan weights. Picking all values before choosing an action makes most of the simulator's attempts fail.
- **Follow the code's macrotasks.** For each event, check what the code does in the same macrotask and what it leaves for later, and model exactly that: `Leases.close()` releases in the macrotask that drains its scope, not in a later one; a message over the bound ends the channel at once. Replay finds where the model gets this wrong.
- **Keep ghost state small.** TLC's state space multiplies with it: a copy of the previous state, kept to check properties of a step, made an instance three times larger. Check such properties in the step and keep a flag; don't store action names, which traces record anyway.

### Stating properties

- **Derive ghost state from what happened, not from the code under check.** A "breach" flag that the model's receive function sets itself can't catch that function forgetting a breach; one derived from the message received can.
- **Give each invariant witnesses:** states it rules out that the checks must reach, so that it doesn't hold for want of reaching anything. Spell out the cases a reviewer wants to see, and known gaps, as scenario tests.
- **Seed bugs to show the checks are strong enough.** Plausible bugs seeded into the model ([spec/mutants.json](../spec/mutants.json), run by `check:spec-mutants`) must each make a check fail; bugs seeded into the code ([mutants.json](../packages/core/test/replay/mutants.json), run by `test:mutants`) must each make replay fail. A seeded bug that passes points at a missing property, a gap in coverage, a part of the model that doesn't do what it should, or behaviour better forbidden than modelled (leasing after the job's VMs were closed) (one did: the coordinator never closed the channel while VMs ran, so no check exercised the host disposing of them). A code mutant that survives may also be code no trace reaches: a loss recorded after the host was stopped on purpose, or the scope's own check of a given-up lease (behind the provider's); seed one where the model does go. A model mutant that survives may be a redundant guard (`JobVms` ignoring a lease handed out after it gave it up, which the session never reports) or change nothing the properties see (a failed `dispose` ending its VM only when the channel's close handlers run, with the same reason); keep only mutants that must be caught, and note such survivors here.

### Checking

- **Run heavy checks one at a time.** TLC uses every core: running it next to the mutants (which edit the sources and run the replays) slows both to a crawl. A mutant run that is killed can leave its bug in a source file: check `git status` after stopping one, and before committing.
- **Simulate for everyday checks, TLC for exhaustive ones.** Simulation of a larger instance (three VMs) runs in `check:spec`; TLC checks small instances (two VMs, one forged message in flight) exhaustively. Note their state counts: a jump points at state that shouldn't be there.
- **Guard with `if`, not `or`, where the guard protects what follows.** In an action, TLC takes each side of a disjunction as a branch of its own and evaluates both: `l.length() == 0 or l[0] == x` reads past an empty list. Apalache and the simulator don't mind.
- **A model check that fails on a fix is the point.** The first fix of the gap found below reported a host's loss when the channel closed; TLC found that the job's release may finish before that.

### Sampling and coverage

- **Each simulated instance has a sampling plan** ([leases_sim.json](../spec/leases_sim.json)). The simulator picks uniformly among enabled actions, and the actions that end a job are nearly always enabled, so uniform traces mostly end within a few steps. The plan gives weights for the actions of `step`, from which `mbt.mjs` generates a `simStep` listing each action as often as its weight (it allows the same transitions as `step`, so model checking is unaffected), and how many traces to sample with each step: mostly weighted, which get deep, and some uniform, which take disruptive actions at moments the weights make rare.
- **Coverage is checked against the model's types.** `check:spec` requires the plan to take every action of `step`, and to reach every value the state's types allow (each variant, each boolean), but those the instance lists as `unreachable`, which it must not reach. Weights that go stale, or a model change that stops reaching something, fail the check, and nothing generated is committed. Finer features (combinations of values, values an action makes true) have no universe the model can give; `--estimate` reports what the plan misses of a ten times larger sample. Run it when changing a model or its weights.

### Replaying

- **Observe the state the model means.** The model's outcome of a lease is how the provider settled it; the caller may see the scope's error first. Decide, for each model variable, where it lives in the code, and observe it there.
- **A test wrapper must pass on every method, optional ones too.** A wrapper that implemented `VmProvider` by hand hid the new `onHostLost`, and replay passed against a model the code no longer followed.
- **Let the code settle before comparing:** after each step, wait for a macrotask (`setImmediate`), so that every microtask has run.
- **When changing the code, run the replay before updating the model.** Its differences show what the change does in the model's terms; then update the model, and run its checks, which may find what the change missed.

### Structuring the code under verification

- **Extract state machines per actor, as the model draws them, not per class.** Lifecycle code (concurrent, with cancellation, timeouts and an adversary) belongs in a core (a state machine that receives one message at a time, one case per model action, and acts only through its outputs; see [mailbox.ts](../packages/core/src/mailbox.ts)) with a thin shell for promises, signals, channels and processes. A core must cover the whole of a model component: a pilot that moved only `RemoteVmProvider`'s bookkeeping into a core, leaving the lease lifecycle in promise code around it, added indirection without giving the model or the replay anything they lacked, and was reverted. Straight-line flows (compile, load, call) stay `async`/`await`; parsing stays in the shell.
- **Keep both replays.** A core replay drives the cores with a trace's events and compares their whole state; the end-to-end replay drives the real shells through their public API, and checks the events they feed the cores against the model's actions, not only the outcomes it can observe.
- **Change the code or the model, never both at once.** Two of the three (model, code, the tests that don't depend on the change) stay fixed and check the third; see [Refactoring the lifecycle](#refactoring-the-lifecycle).

## Refactoring the lifecycle

The lifecycle code doesn't match the models' structure: the coordinator's view of a job and its host, one component of the model (`Coord`), is spread over eight classes in two packages, joined by promises (`VmProvider.lease`, `VmOwner.adopt`, abort signals):

| Layer                        | What it decides                                    |
| ---------------------------- | -------------------------------------------------- |
| `runJob`, `grade`, `compile` | the job's flow                                     |
| `VmPool`                     | slot order, reusing VMs, isolation                 |
| `Leases`                     | why the job stops; `Cleanup`                       |
| `VmScope`                    | ownership; handing out or giving up                |
| `PoolJob`                    | the job's turn; which host process; one per VM     |
| `ProcessPool`                | turns across jobs; failure                         |
| `HostProcess`                | spawn, heartbeat, kill, teardown                   |
| `HostedVm`                   | the dispose bound; a VM that owns its host process |
| `RemoteVmProvider`           | the channel's ending; the VM table; RPC            |

Their joints are where the order of promise callbacks decided outcomes, and what the replay can't observe. Nothing outside the repository depends on these APIs, so the layering is redone around the models' actors.

### Target architecture

- **One core per actor,** matching a model component:

  | Core                                 | Replaces                                                                                                  | Model                            |
  | ------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------- |
  | `JobVms` (one per job attempt)       | `Leases`, `VmScope`, `VmPool`, `PoolJob`'s choice of host                                                 | the coordinator's job            |
  | `HostSession` (one per host process) | `RemoteVmProvider`, `HostedVm`, `HostProcess`'s decisions (ending, heartbeat and dispose bounds, killing) | the coordinator's channel, host  |
  | `HostServer` (in the host process)   | `serveVmProvider`, the serving loop of `host-process.ts`                                                  | `host.qnt`                       |
  | `Pool` (one per process pool)        | `ProcessPool`'s turns and failure                                                                         | the pool model (to come)         |
  | `TestSession` (later)                | `test-session.ts`                                                                                         | the test session model (to come) |

- **Explicit messages, run to completion.** Cores talk only by messages, through one FIFO queue per process. An outside event (a channel message, a timer, a process exit, a call of the job's code) is processed with every message it causes before the next one: the model's atomic action. Order is the queue's, not the event loop's, so the model can follow it exactly.
- **Promises only at the edges.** The job's flow stays `async`/`await`, on a new API without `VmProvider` or `VmOwner` (`await vms.lease(role, signal)`, `vms.release(vm, clean)`, `vms.close()`), whose promises the shell settles from the cores' effects. Processes, cgroups, users, workers and the runtime adapters stay I/O shells, whose results come back as events. VM operations (compile, call, ...) become events too, a request with an opaque payload and its reply, so that the cores know what is in flight; parsing their payloads stays in the shell.
- **One path for local VMs.** Without host processes (browsers, tests), the coordinator talks to an in-process `HostServer` over an in-memory channel, which replaces `LocalVmProvider`.

### Keeping it correct

The model and the code are never changed together: at every step, two of the three (model, code, the tests that don't depend on the change) stay fixed and check the third.

- **Phase A: the model is frozen, the code changes.** The current model, its properties and its TLC results are the specification. Each step must replay against it without a difference.
  - The replay harness has to follow the code's new APIs, which is where a regression could slip through. So it first gets an observation layer, its only part that changes with the code: what it reads of the leases' outcomes, the VMs' ends, the requests sent, the ending and the cleanup. The comparison and the model stay as they are.
  - After each step, the seeded code bugs are ported to the new code, and each must still fail the replay: the adapted harness still has teeth.
  - The tests that don't depend on internals stay unchanged as further checks: the job-level tests (`runJob`, `compileGraders`) and the integration tests, which run real host processes. Unit tests of internals that go away (`VmScope` and `Leases` in `handoff.test.ts`) have their scenarios ported to the new API; until then, the fixed checks carry the weight.
  - Where the run-to-completion queue changes an order the model fixes, the replay shows it, and either the code keeps the old order, or the model changes in a commit of its own, with the code frozen at that point: checked by the model's properties and TLC, and by the replay against the frozen code.
- **Phase B: the code is frozen, the model changes.** The model is rewritten one-to-one with the cores (`coordinator.qnt` split into `job_vms.qnt` and `host_session.qnt`, each function named after a core's event; the system routing messages as the queue does). It must replay against the frozen code (which agreed with the old model on the same traces, so the two models agree), carry the same properties on the same observables, and pass `check:spec` and TLC. The old model is retired only then; the core replay is added.

### Steps

Each step is a commit of its own, and passes the unit tests, `check:spec`, the replay with its seeded bugs, and the integration tests.

1. The replay's observation layer (no change to the code).
2. The runtime primitive: the queue, `step`, effects, with tests.
3. `HostSession`, behind the current `RemoteVmProvider` and `HostProcess` APIs at first. Its callers are still promise code, whose reactions (`VmScope` giving up each lease as its scope closes) run outside the mailbox: until step 4, the requests that fail as the channel closes settle in a microtask, as they did before.
4. `JobVms`, with the new job API: `run`, `grade`, `compile` and `compile-graders` move to it; `VmScope`, `Leases`, `VmPool`, `PoolJob` and `VmProvider` go. Done as: `JobVms` decides the leases, the job's turn and hosts (shared, or one per VM, one at a time) and the cleanup; `Leases` stays as its shell, with the API the job's code had; jobs get hosts from `Hosts` (`ProcessPool`, or `LocalHosts` in this realm: one path for local VMs already, through `serveVmProvider` until step 5); `VmProvider` stays on the hosts' side until then. `VmPool` (the slot, and keeping a VM for the next test) stays edge code for now: the model has no `Slot` yet, and it moves into `JobVms` with it. The model starts with its host there, which the replay gets by preparing the job's host ahead (`Leases.prepare`). A session reports the requests that fail together as one batch, so that the job learns of all of them before it acts on any, as the model's `settle` does.
5. `HostServer`, with local VMs through it. Done: `HostServer` decides what becomes of each VM a host serves (`host.qnt`'s steps), and its shell `serveHost` boots them with runtime adapters and runs their operations; `serveVmProvider`, `LocalVmProvider`, `VmProvider` and `RpcPeer` (whose two sides the two cores now keep) are gone. The replay still scripts the host; the job tests run every VM through it.
6. `Pool`. Done: `Pool` ([pool.ts](../packages/node/src/pool.ts)) decides the jobs' turns, whether a host process may start, and when the pool has failed; `ProcessPool` is its shell. No model covers it yet (see [Next](#next)): unit tests check it.
7. Phase B: the models, and the core replay. Done. The core replay ([cores.test.ts](../packages/core/test/replay/cores.test.ts)) drives a `JobVms` and a `HostSession` in one mailbox with each trace's outside events, and compares their whole state, and what the session sent, with the model's after every step; every seeded code bug fails it too. The models: the old `coordinator.qnt` and `rpc.qnt` are retired. The new model replays against the frozen code, passes the same properties (and one more, `sameEnds`: the job and the session agree on how each VM ended), and TLC; its state counts (0.75 and 6.8 million) are close to the old ones. Of ten bugs seeded into it, two survived at first and showed gaps, now closed: `releasedWhenDrained` relied on the model's own bookkeeping, and no scenario closed the channel while the job had no VM.

All seven steps are done. Steps 3 and 4 are the large ones. Mid-way, the code is half old structure and half cores: the price of keeping an anchor at every step.

## Status

The `leases` model ([leases.qnt](../spec/leases.qnt) and the modules it uses) covers `JobVms` (behind `Leases`), `HostSession` and `HostServer` for one student host process, from the job's turn and the host's start, honest or compromised, with leasing and disposing as the only requests.

- **Properties:** fourteen safety properties against any host (e.g. a VM whose lease failed is disposed of; `Cleanup` is `clean` only if no host was lost or in breach of the protocol, no VM's teardown is unconfirmed, and the release fulfilled), and six correctness properties with an honest host (e.g. it is never taken for lost; a VM's end as recorded is how it ended; it reports a VM's exit before confirming its disposal).
- **Checks:** simulation of 2500 traces per run (2000 weighted, 500 uniform), which take all 24 actions and reach all 147 reachable values of the state; TLC, exhaustively, about 0.76 million states with an honest host (14 s) and 6.9 million with a compromised one (5 min, on 24 cores). Each of the 13 bugs in [spec/mutants.json](../spec/mutants.json) fails a check (two more, which can't, are noted under _Seed bugs_).
- **Replay:** the 2500 traces, end to end against the coordinator's shells and cores over a scripted channel, and against the cores alone, comparing their whole state; the host's messages are taken from the trace. Each of the ten bugs seeded into the code fails both.
- **Found:** a host lost, or in breach of the protocol, while the job had no VM on it reached `RemoteVmProvider` but not `Leases`, so the job's `Cleanup` could be `clean`. Fixed: `VmProvider.onHostLost` reports such a loss, `RemoteVmProvider.lose` reports it at once, and `HostProcess` records its process exiting as soon as it learns of it.
- **Not covered yet:** VM operations other than leasing and disposing, grader requests, `Slot`, the channel, liveness, inductive invariants, and the honest host's code (replay scripts the host).

Verifying by parts (step 2 of the _Plan_) covers `HostServer` and `HostSession`, the latter against any host, for any number of leases:

- **Checks:** `check:obligations`, about 12 minutes: the session's R, `Cover`, L and P on 163,036 abstract states (P, the longest, about 3 minutes); `HostServer`'s on 82; the compositions up to 12,588 (the session's contract with the honest host's); `Sim`, seven Apalache goals, in under 2 minutes. Each of the 18 seeded bugs fails the check it names (`check:obligation-mutants`, about 4 minutes).
- **Found:** the session's contract took a compromised host's answer to a lease never asked of it as due; only the first answer to a lease asked counts now.
- **Concrete and abstract** (`parts.mjs`): `HostServer` and `HostSession` refine their contracts on the channel (`by_vm`), and `HostSession` its contract toward the job (`by_lease`), against their assumptions, with their invariants proved inductive; the channel's A and S hold of its two contracts composed, and the job port's S of the session's. R's 15 goals with Apalache, symbolic (all 15 also by hand in Lean, with `--lean-r`), and M's and O's 39 in Lean, for any size (38 by the generic tactic, one by hand), 8 at a time, none over 140 s, then 22 TLC checks, about 8.5 minutes in all; TLC's, on compositions of some 1,500 states, take about 11 s each, mostly its start-up. The concrete models are the replay's, and the replay still passes: `host_session.qnt` iterates over its VMs' ids instead of `range(0, nextId)`, which Apalache can't bound, and ignores a host's report of the end of a VM it doesn't have (a negative id), as the code does, rather than reading a record that isn't there.
- **Learnt:** integers in a small range made checks start from one VM at most; symbolic ones cost the slowest goal 70 s alone at two entries per collection, against 369 s at three (233 s with set elements and map keys picked in order). With two concrete leases, the session's R passed 10 million states, against 88,285 with one: hence the reduction over leases. Returning steps as sets of results made Apalache materialise them, ten times slower than picks, a guard and a function; and a global invariant proved of every record cost half again as much as one per view, proved of one. A per-view abstraction must see what concerns every view (ids no view has); an order between views (ids leased in increasing order) it can't see without a message to every view on each lease, which made the abstract compositions infinite: `ToHost` asks only for fresh ids instead, as the host refuses one out of order anyway. Checking `Sim` over a concrete instance's reachable states is the original problem again; symbolically, it is local. Summarising the other leases by every entry was too slow (the session has some 2,700); by representatives, which `Cover` checks, it isn't. Composing every contract stalled; composing per check doesn't. A free source that sends anything breaks checks that hold of the system (it sent the honest host a disposal before any lease); kept to its reader's assumption, it doesn't, and stays sound.

## Plan

Steps in order, each ticked once committed. Each is a commit of its own, or two where code and model both change (see _Keeping it correct_). This plan replaces extending the composed `leases` model, which grew too large to check (1 to 15 minutes of TLC per instance on 24 cores with a host per VM, multiplied by each extension).

### 1. Drop the neologisms "core" and "shell"

- [ ] In the code, `Core<M>` ([mailbox.ts](../packages/core/src/mailbox.ts)) becomes `StateMachine<M>`. In prose and comments, name the class (`JobVms`, `HostSession`, `HostServer`, `Pool`) or say "state machine", and say what a wrapper does (e.g. "turns its outputs into promises, I/O and timers") instead of "shell"; the "core replay" becomes a state machine's replay against its own model. Names only: every test, replay and check passes unchanged.

### 2. Verify the `leases` state machines by parts

With the code frozen (see _Verifying the system by parts_). Stop and revise the design where a step shows it wrong.

**The method, indexed** (`check:obligations`, [compose.mjs](../spec/compose.mjs) and [obligations.mjs](../spec/obligations.mjs); it runs until the concrete and abstract pipeline replaces it):

- [x] Check it by hand on the smallest case: `HostServer` against the honest host's contract, driven by what the coordinator may send.
- [x] Derive the obligations from a manifest ([system.json](../spec/system.json)), refusing one that doesn't cover the system.
- [x] Reduce over leases: every part indexed, every obligation checked on an abstract instance for lease `i`, the other leases summarised by representative entries, which `Cover` checks.
- [x] Check the abstraction (`Sim`) symbolically, with Apalache: one goal per module.
- [x] Compose per check: A and S compose only the contracts they need, the others free sources kept to their readers' assumptions.
- [x] Seed bugs for every kind of obligation and for the generator; run them, and the obligations, by what a change touches (`--changed`).

**The method, concrete and abstract** (see _Concrete and abstract_; [parts.mjs](../spec/parts.mjs), with its manifest [parts.json](../spec/parts.json)):

- [x] Concrete components as the models the replay checks the code against, behind the ports the code has; contracts, assumptions and their abstract counterparts per view; steps as picks, a guard and a function.
- [x] Per component, its refinement of its contract, through a state mapping and the links' message abstractions, with its per-view invariants proved inductive: Apalache, one goal per input port and one for its own steps, from every state with up to `size` entries per collection, its integers symbolic.
- [x] Per assumption, its abstract counterpart follows it and implies it.
- [x] A and S on compositions of abstract parts, with TLC; free sources kept to the abstract assumptions; each composition's queues checked bounded first, so that a contract sending without bound fails fast instead of making TLC run for ever.
- [x] Per observer: a concrete property, its abstract counterpart following it, its invariants implying the concrete ones, and its pending predicates equal to the concrete ones (a leads-to needs both directions).
- [ ] Translations between abstractions, and views of pairs, for the first property that spans two identities (a lease and its VM).
- [ ] A fixed set of seeded bugs in the generator, one per kind of check.
- [ ] Switch over: `parts.mjs` replaces `compose.mjs`, `generate.mjs` and `obligations.mjs`; the indexed modules go.
- [x] M and O for any size, in Lean: the parts' definitions through Quint's Lean embedding, the goals by a generic tactic, and by hand where a list of any length needs induction.
- [ ] R for any size, in Lean (`parts.mjs --lean-r`), proved by hand: the generic tactic searches for the whole argument anew in every case, which takes minutes a goal, and fails as the models grow. A hand proof (`spec/proofs/R_<component>_<abstraction>.lean`) states once what each step does (it changes one record and tells only about it), proves that a step about another VM leaves the view as it was, and computes the step about the view on its one record; it checks in seconds. All 15 goals are proved, each module's in under 15 s with its model's lemmas: `HostServer`'s and `HostSession`'s, in both abstractions. The proofs grow with the models, though: most of their length is the same frame argument, made again for each step. A model that looks a record up where the code does, rather than searching for it, saves one such argument: the session finds a lease's VM in its map from leases to ids (`#ids`), not by a fold over its VMs. Left: the steps written as a few keyed updates (one record, every record, a fold whose step touches one record), each with its frame lemma proved once; then R in Lean by default, and dropping Apalache and `size`.
- [ ] Run the checks in CI on each push, selected by what the push changed, and the seeded bugs when the method changed.

**The state machines, each against its environment's assumptions:**

- [x] `HostServer` against the honest host's contract (indexed): each request answered; a VM's exit reported before its disposal is confirmed; fair: answering.
- [x] `HostSession`, indexed, against any host (`AnyHost`, `AnyProcess`), toward the job and the host: a lease asked of the host once, and only of a lease the job asked; a disposal once, only of a VM asked for; its stream ended once, last; a lease's outcome and a VM's end each reported once, only of a lease asked; the host reported lost once. Progress: a lease asked is answered once the host answered it, the job gave it up, or either stream ended.
- [x] `HostServer` (concrete: [host_server.qnt](../spec/host_server.qnt) over `host.qnt`) refines the honest host's contract in the `by_vm` abstraction, against `ToHost`: fresh ids (an id below one seen, it refuses, which its contract allows), disposals only of VMs leased, once.
- [x] `HostSession` (concrete: [session_component.qnt](../spec/session_component.qnt) over `host_session.qnt`) refines its contract toward the host in the `by_vm` abstraction, against any host: each VM leased once; disposed of only once leased, once; its stream ended once, last. On the channel, A holds of both contracts, and the host port's properties ([port_observer.qnt](../spec/port_observer.qnt)), their progress and witnesses, of the two composed (1,568 abstract states).
- [x] `HostSession` refines its contract toward the job in the `by_lease` abstraction (a view per lease, by the job's number for it), against `FromJob` (each lease once, by a number not negative) and any host. A lease is answered once, and only one asked; one given up, only as given up; handed out or refused only while the channel is open. Its VM's end is reported once, only of a lease asked. The requests that failed as the channel closed come as one message listing them, as the code's (to a lease, the part about it), only once the channel closed, failing as the host was stopped, or else lost. The host is told lost once, only once the channel closed, and never once stopped. The job port's properties ([job_port_observer.qnt](../spec/job_port_observer.qnt)) and their progress hold of the contract (1,576 abstract states): a lease given up, or asked once the channel closed, is answered, and its VM's end reported. No lease can tell which VM a request to the host is about, so the contract can't say that a lease is handed out only if the host granted its VM: that needs views of pairs. (A single VM's end only after its host's teardown comes with step 3.)
- [ ] Find out whether the code can tell the job that a lease failed as lost before it tells it the host was lost. The model allows it: the host's stream ends, the job asks for a lease before the channel's close handlers run, the request fails at once, and `settle` reports it before `ended` decides the host was lost. It depends on whether the code always posts `ended` before such a failed request's `settle`.
- [ ] `JobVms` as a component, replacing `JobStandIn`. Its contract toward each session: a lease asked once per VM; a give-up or disposal only of what it asked; the host stopped once released. Progress: if its sessions answer each lease, then once closed it is released. A caller's mistake (`cLease` after `close()`) is an input its contract accepts and answers with a refusal, not an action the model forbids.
- [ ] The pool and the job's own process events stay outside assumptions (`PoolStandIn`) until `Pool` is modelled (see _Next_).

**Properties,** each of [leases_props.qnt](../spec/leases_props.qnt) accounted for:

- [x] `HostServer`'s own (L): `reportsExitFirst`, `cleansUp`.
- [x] `HostSession`'s own (L): `breachMakesLost`.
- [ ] `JobVms`'s own (L): `releasedWhenDrained`, `stepsKept`.
- [ ] Against any host (S): `cleanIsClean`, `cleanNeedsHost`, `cleanupReflectsEnds`, `breachNotClean`, and the rest of `safety`.
- [ ] With an honest host (S): `honestNotLost`, `honestFaithfulEnds`, `honestEndsAreReal`, `honestAnswers`. `honestNotLost` needs indexed messages or an observer per lease: a breach is a message about one lease, and the report that the host is lost is global.
- [ ] Liveness: `Leases.close()` settles against any host.
- [ ] Each bug of the composed model ([spec/mutants.json](../spec/mutants.json)) fails some obligation.

**Replays and retirement:**

- [ ] Each state machine's code against traces of its obligation R, the environment's messages taken from the trace, as [cores.test.ts](../packages/core/test/replay/cores.test.ts) does now against the composed model.
- [ ] The wrappers between state machines (`Leases`, `serveHost`, channels) against traces of the models composed (simulated only, for this replay), as [leases.test.ts](../packages/core/test/replay/leases.test.ts) does now.
- [ ] Each of the code's seeded bugs ([mutants.json](../packages/core/test/replay/mutants.json)) still fails a replay.
- [ ] Retire `leases.qnt` and its instances, once the properties and replays account for all they checked.

### 3. Hosts of their own, and two roles

- [ ] Fix the code, with the model frozen: with a host per VM, a report of its VM that the coordinator can't read (`ExitedInvalid`) ends the VM `unconfirmed`, which stops the host on purpose (`#markExited` with `singleVm` calls `#end({ stopped })`) before `#breach` can count it as lost. The job fails all the same, but the host isn't counted as lost: breach first.
- [ ] `JobVms`: hosts of their own, by number, and two roles (`Scope`, `startOwn`, `stopHost`, `cancelled`, `HostDropped`, `jTurnFailed`, `jHostTorndown`), with their properties (`oneOwnHostAtATime`, `queuedOnlyForTurn`, `failedOwnHostStopped`, `stoppedAsItStarts`). A host is asked to start only before the job's release; one starting at the release may still come up, and is stopped as it starts.
- [ ] `HostSession`: the single-VM teardown (`singleVm`, `torndown`, `reportSingleVm`), with `ownVmEndsAfterTeardown`. A session then learns of its VM's end before the job does, so properties about a VM's end must read the session too.

A first attempt in the composed model is in a local git stash ("Host per VM in the composed leases model"): these pieces, its scenarios and [mbt.mjs](../spec/mbt.mjs)'s sampling in batches carry over; what it composed doesn't.

### 4. The lease timeout

- [ ] A timer action of `JobVms`: a slow host counts as lost.

## Next

After the plan, in order, each ticked once committed:

- [ ] **`VmPool` into `JobVms`,** with a model of `Slot`; then a model of `Pool`.
- [ ] **Generate the model's types** for the replay from `quint compile --target json` (Zod schemas and an interface with one handler per action), committed and regenerated in CI, to replace the hand-written [leases-model.ts](../packages/core/test/replay/leases-model.ts).
- [ ] **TLC in CI,** on the small instances, with Java; then **liveness** under fairness: `Leases.close()` settles against any host; every request to an honest host gets its reply.
- [ ] **More replay configurations:**

  | Coordinator side         | Host side                                | Channel                                        | Traces        | Checks                                                       |
  | ------------------------ | ---------------------------------------- | ---------------------------------------------- | ------------- | ------------------------------------------------------------ |
  | scripted                 | real (`serveHost` with the fake runtime) | in memory                                      | honest        | the host's code when it isn't hijacked                       |
  | real                     | real                                     | in memory                                      | honest        | both sides together                                          |
  | real                     | real, in a host process                  | real (pipes, frames)                           | honest        | the same across a process boundary, in the integration tests |
  | scripted sender/receiver | —                                        | real (`frames.ts`, `ipc-channel.ts`, `rpc.ts`) | channel model | the transport, with chunk boundaries chosen by the trace     |

- [ ] **The channel model:** a sender's messages, cut into frames, arrive as byte chunks of any size; the receiver gets each whole, once, in order, up to a close; it refuses a message over the bound from its header, and closes; an incomplete frame at close is never delivered; each side queues within its bounds (16 requests at once for a grader host, none for a sandbox host).
- [ ] **Extend the `leases` model:** VM operations (compile, load, call, recycle) with their outcomes and output limits, grader requests, and `Slot` (a job's VMs of a role hold its slot one at a time; every slot taken is freed).
- [ ] **Inductive invariants,** with Apalache for fixed constants and Veil for all of them, each confirmed by the other where both apply.
- [ ] **The process pool and teardown** ([process-pool.ts](../packages/node/src/process-pool.ts), [pool-job.ts](../packages/node/src/pool-job.ts), [uid-allocator.ts](../packages/node/src/uid-allocator.ts), [cgroup.ts](../packages/node/src/cgroup.ts)), over the environment's ghost state: a uid is handed out only if no live process has it; with `process` isolation, a role's next VM is leased only once the previous one's cgroup is removed; after the pool failed, no host process starts; an unconfirmed teardown never lets a job be graded again.
- [ ] **Test sessions and the grader protocol** ([test-session.ts](../packages/core/src/job/test-session.ts), [grade.ts](../packages/core/src/job/grade.ts), [run.ts](../packages/core/src/job/run.ts)): each planned test is recorded exactly once; an outcome the host decided overrides the grader's verdict; a VM is reused only after an ending that allows it; the maximum score doesn't depend on how far grading got.
- [ ] **Information flow between grader, coordinator and student:** with student-controlled state labelled, nothing labelled reaches a verdict except through call replies; with `process` isolation, nothing a test's student VM did reaches a later test's VM.
- [ ] **Trace checking of real runs:** the code logs its lifecycle events in the integration tests, and the logs are checked against the models, covering interleavings only real processes produce.

## Risks

- **The models drift from the code.** Replay runs in CI, so a change that disagrees with a model fails there.
- **Replay covers only the traces it replays,** and the shell between components is exercised, not verified: races that no sampled trace produces stay possible. Coverage checks, the shell's event log, and trace checking of real runs narrow this.
- **Quint depends on one company,** which is building a commercial product (Quint Studio) next to the open-source tools. The models export to TLA+, ITF is an open format, and our tooling doesn't depend on Quint's libraries.
- **Tool bugs:** pinned versions, and results confirmed by a second backend.
- **The environment assumptions are assumptions:** the image smoke tests check those they can; the rest are stated where the models use them.
