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
| [Veil](https://github.com/verse-lab/veil) on Lean 4         | Inductive invariants for every value of the constants (not used yet)                           | Apache-2.0 |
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

| File                                                                                                                                                                    | Contents                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [vm.qnt](../spec/vm.qnt), [wire.qnt](../spec/wire.qnt), [messages.qnt](../spec/messages.qnt)                                                                            | Shared vocabulary: how a VM ends; the messages between coordinator and host; the messages between the coordinator's cores                                                                                                                                                                                                                                 |
| [job_vms.qnt](../spec/job_vms.qnt), [host_session.qnt](../spec/host_session.qnt), [host.qnt](../spec/host.qnt)                                                          | Components, one function per message their cores receive: `JobVms` and `HostSession`; the host's `HostServer`                                                                                                                                                                                                                                             |
| [leases.qnt](../spec/leases.qnt)                                                                                                                                        | A system: its state variables, its actions as the outside events the cores' shells post, the mailbox they drain, and a compromised host                                                                                                                                                                                                                   |
| [leases_props.qnt](../spec/leases_props.qnt), [leases_test.qnt](../spec/leases_test.qnt)                                                                                | Its invariants and witnesses; its scenarios, run by `quint test`                                                                                                                                                                                                                                                                                          |
| [leases_instances.qnt](../spec/leases_instances.qnt)                                                                                                                    | The small instances TLC checks                                                                                                                                                                                                                                                                                                                            |
| [leases_sim.json](../spec/leases_sim.json)                                                                                                                              | The simulated instance: constants, weights, sampling plan, witnesses, values it can't reach                                                                                                                                                                                                                                                               |
| [system.json](../spec/system.json), [compose.mjs](../spec/compose.mjs), [obligations.mjs](../spec/obligations.mjs)                                                      | Verifying by parts: the manifest of the system, the generator of its obligations, and their runner (`check:obligations`)                                                                                                                                                                                                                                  |
| [host.qnt](../spec/host.qnt) (as a component), [honest_host.qnt](../spec/honest_host.qnt), [to_host.qnt](../spec/to_host.qnt), [host_props.qnt](../spec/host_props.qnt) | `HostServer`'s events; the honest host's contract; what the coordinator sends a host (the host's environment assumption); the host's local properties and witnesses                                                                                                                                                                                       |
| [session_contract.qnt](../spec/session_contract.qnt), [host_port.qnt](../spec/host_port.qnt)                                                                            | A stand-in for `HostSession`'s contract on its port to the host; an observer of the channel to the host (system properties)                                                                                                                                                                                                                               |
| [parts-mutants.json](../spec/parts-mutants.json), [circular.json](../spec/circular.json), [circular.qnt](../spec/circular.qnt)                                          | Bugs seeded into the parts, each with the obligation that must catch it; the circular progress example, which must fail                                                                                                                                                                                                                                   |
| `spec/generated/`                                                                                                                                                       | The simulated instances' modules, generated by `mbt.mjs` (git ignores them)                                                                                                                                                                                                                                                                               |
| [packages/core/test/replay/](../packages/core/test/replay/)                                                                                                             | The replay: trace decoding, the model's types, the end-to-end replay (`leases.test.ts`: what is compared in `leases-observed.ts`, and the observation layer that drives and reads the code in `coordinator.ts`), the core replay (`cores.test.ts`), the model's host messages on the wire (`wire.ts`), and the bugs seeded into the code (`mutants.json`) |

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

One model of every state machine together doesn't scale: a composed `leases` model with hosts per VM took up to 15 minutes per TLC instance on 24 cores, and each extension multiplies that. Checking a few state machines together instead proves nothing about the interactions left out. This section sets out how the system is verified from its parts: the proof rule, what is checked to meet each of its hypotheses, and what it leaves unproven. It is the design to implement in step 2 of the _Plan_; nothing of it is implemented yet.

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
- **Composition** follows the code's mailbox: delivering a queue's head is a step of its receiver; an outside event is taken only when the mailbox's queue is empty (run to completion); components in different processes are joined by a channel. Each delivery is a step of its own, and properties are evaluated only at quiescent states. This has the behaviours `postAll` has now, with more states between them; how many more is measured in step 2.2 of the _Plan_.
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
- **Not pursued:** learning the `Eᵢ` automatically (Cobleigh, Giannakopoulou and Păsăreanu, 2003; Farzan et al., 2008 for liveness): worth it only if writing them by hand proves the bottleneck.

### Mechanisation

The obligations are derived, not listed: [compose.mjs](../spec/compose.mjs) reads a manifest of the system, [system.json](../spec/system.json) (see _The manifest_), refuses it unless it covers the system, generates a Quint module per obligation into `spec/generated/parts/` (not committed), and lists the checks TLC must run on them; `check:obligations` ([obligations.mjs](../spec/obligations.mjs)) runs them.

- **The manifest declares every part,** each a Quint module of pure functions named by templates (`$s` the part's state, `$m` a message): components (their ports, the events they take by themselves and which of them are fair, the contracts they refine, the environment assumption on each input port), contracts (what each may send on each port, and its progress), assumptions (safety monitors of one port: they have no progress, and the manifest refuses one with any), links (from a contract's output port to another's input port), and observers (the system's properties).
- **Progress is declared once,** as a contract's fair steps: for each, when it is pending, and the messages that take it. From that one declaration come P (under the component's own fairness, each pending step is taken), the weak fairness S assumes of the contract, and a check in R that each step stays enabled while pending (so that its fairness is the leads-to P checks). A contract also reads each message sent to it, and the close: S assumes this of it, which R and P give, since R checks that the component can read whenever a message waits (`accepts`), and P assumes the component reads fairly, as the event loop does. Outside assumptions declare their progress the same way, and it is assumed without a P.
- **System properties are observers:** monitors of links, with invariants over their state, progress as pending steps, and witnesses. S checks their invariants on the contracts composed, and their progress under the contracts' fairness.
- **Coverage, not discipline:** the manifest is refused if any `.qnt` file is in no part and not listed (vocabulary, legacy, or a check of the method); if a class of the code that implements a state machine (`Core` in [mailbox.ts](../packages/core/src/mailbox.ts)) is modelled by no component and not listed as unmodelled; if a component refines no contract, or an input port of it has no assumption; if a contract is neither refined by a component nor declared an outside assumption; if a port of a contract is unlinked, or linked twice; or if a part has a key the generator doesn't know. A missing obligation can't show up as a failing check, so coverage is what makes the list complete: each obligation follows from the theorem's hypotheses for each part the manifest must declare.
- **Dead ends are reported:** every generated module states `always(enabled(step))`, with a stuttering step only where every part may stop.
- **Seeded bugs** ([parts-mutants.json](../spec/parts-mutants.json)) show that each obligation catches what it should: a component that refuses, never answers, reorders its outputs, or lacks its fairness (R or P); a contract too strong (R), too weak (S), with too little progress (S), or with a fair step not enabled while pending (R); an assumption too weak (R) or too strong (A). The circular progress example ([circular.json](../spec/circular.json)) is generated like the system, and its progress and dead-end checks must fail.

### The manifest

A manifest ([system.json](../spec/system.json), or [circular.json](../spec/circular.json) for the check of the method) is a JSON object. Expressions in it are Quint templates, evaluated in the generated module, which imports the vocabulary and the modules of every part it composes with `.*` (so their names must not clash). In a template, `$s` is the part's state, `$m` a message, `$e` an event, `$k` a fair step, and `$a`, in a component's witnesses, the state of its contract; each is substituted parenthesized. A template that names a variable its place doesn't bind is refused.

**Top level:**

| Key           | Meaning                                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `constants`   | Name to Quint type: the constants every generated module declares (`N`, the VMs a host may serve)                                         |
| `instances`   | Name to values of the constants: each obligation is checked once per instance, as `<check>#<instance>`                                    |
| `modules`     | `vocabulary` (imported by every generated module), `legacy` (the composed model, until it is retired) and `method` (checks of the method) |
| `unmodelled`  | The classes of the code's state machines that no component models yet                                                                     |
| `components`  | Name to component (below)                                                                                                                 |
| `contracts`   | Name to contract                                                                                                                          |
| `assumptions` | Name to environment assumption                                                                                                            |
| `links`       | Name to `{ from: "Contract.port", to: "Contract.port" }`, from an output port to an input port of the same type                           |
| `observers`   | Name to observer                                                                                                                          |
| `expect`      | Check name (without instance) to `violation`: checks that must fail (the check of the method)                                             |

**A component** models a state machine of the code. A step of it is one input, a message read, the close of an input port read, or one of its own events, and gives a result: a record with its next state and, per output port, the messages it sends, in order.

| Key          | Meaning                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`     | Its Quint module                                                                                                                                                              |
| `code`       | The class that implements it, which must implement `Core` (a state machine of a mailbox)                                                                                      |
| `state`      | Its state's type; `init`, its initial state                                                                                                                                   |
| `running`    | `$s`: whether it takes steps; every step requires it                                                                                                                          |
| `final`      | `$s`: whether it may stop here (no step is then a dead end)                                                                                                                   |
| `result`     | The field of a result that holds the next state                                                                                                                               |
| `events`     | `all`: the finite set of its own events; `step` (`$s`, `$e`): the set of results the event may give now, empty if it can't happen; `fair` (`$e`): whether it is weakly fair   |
| `in`         | Port to `{ type, receive, close }`: `receive` (`$s`, `$m`) gives the result of reading a message; `close` (`$s`), of reading the port's close, if its assumption may close it |
| `out`        | Port to `{ type, field }`: the field of a result that holds the messages it sends on the port                                                                                 |
| `assumes`    | Input port to the assumption on it; each input port has one                                                                                                                   |
| `contracts`  | The contracts it refines; at least one                                                                                                                                        |
| `properties` | `module`, the module of its local properties; `invariants`, name to `$s`; `witnesses`, name to `$s` and `$a`, each to be violated                                             |

It reads each input port fairly (the event loop runs), and takes its fair events fairly; nothing else of it is fair.

**A contract** is what a component's neighbours may rely on, over its ports only: its state is a function of the messages its ports carry, so it is its own refinement mapping. As a monitor (in R), it reads what its component reads and checks what it sends; as a generator (in S), it reads, and sends one message it may send per step. It reads each message sent to it, and the close, fairly.

| Key                                | Meaning                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`, `state`, `init`, `final` | As for a component                                                                                                                                                                                                                                                                    |
| `outside`                          | `true` if no component refines it: it is then an outside assumption, whose progress S assumes without a P                                                                                                                                                                             |
| `in`                               | Port to `{ type, receive, close, while }`: `receive` (`$s`, `$m`) and `close` (`$s`) give its next state; `while` (`$s`), when it reads (outside contracts only)                                                                                                                      |
| `out`                              | Port to `{ type, may, sent, universe, close }`: `may` (`$s`, `$m`) whether it may send `$m`; `sent`, its next state; `universe`, the finite set of every message of the port; `close` (`$s`), its state once it closed the port, which it may do at any time (outside contracts only) |
| `progress`                         | Its fair steps: `steps`, a finite set; `pending` (`$s`, `$k`); `answers`, port to (`$s`, `$k`): the messages that take the step, each of which it may send                                                                                                                            |

A fair step is weakly fair, and R checks that while it is pending, some answer is there to send. It is taken by sending an answer, or ends otherwise once it is no longer pending. Its progress is then `pending ~> not(pending)`, which P checks of the component.

**An assumption** is what a component relies on about one input port: a safety monitor, with no progress. `module`, `state`, `init`, `final` as above; `type`, the port's; `may`, `sent` and `universe` as for a contract's output port; and `close` (`$s`), its state once the port is closed, if the environment may close it.

**A link** is a FIFO queue from its sender to its receiver, with whether the sender closed it, and whether the receiver read the close. The sender appends, until it closes; the receiver reads its head, and the close once it is empty.

**An observer** states system properties over links. `module`, `state`, `init`; `taps`, link to `{ send, read, close }`, its next state (`$s`, `$m`) when a message is sent into the link, read from it, or the link is closed; `invariants` and `witnesses`, name to `$s`; `progress`, as a contract's but with no answers: under the contracts' fairness, `pending ~> not(pending)`.

**What the manifest leaves out, and why** (the manifest itself is formal input only; reasons go here):

- **Unmodelled:** `JobVms` and `HostSession` are in the composed model only, until step 2.2 of the _Plan_ makes them components; `Pool` isn't modelled yet (see _Next_).
- **Outside contracts:** `SessionToHost` stands in for `HostSession`'s contract on its port to the host, until step 2.2; `X` and `Y` of [circular.json](../spec/circular.json) are the check of the method, and refined by nothing on purpose.

**What is generated:**

- **`R_<component>_<contract>`,** per contract a component refines. Variables: the component, the contract's monitor, per input port its link and its assumption's monitor, and whether a step sent what the contract doesn't allow. Steps, one at a time: the environment sends on an open link any message its assumption allows, or closes it; the component reads a link's head, reads its close, or takes an event, each while running; it stops once it and every assumption are final. Checks: `R` (nothing sent that the contract doesn't allow; whenever a message or a close waits, the component runs; each pending fair step has an answer it may send), `L`, `P`, `V:…:noDeadEnd`, `V:…:fairness` (fairness is satisfiable: its negation must fail), and the witnesses.
- **`S_<manifest>`:** every contract, link and observer, and an assumption's monitor on each link into a refined contract's port. Steps: each contract reads (while its `while` holds) and reads closes, sends any message it may on an open link, takes a pending fair step by sending an answer, or closes a port; it stops once every contract is final. Checks: `A` (each assumption allows every message read through it), `S` (the observers' invariants, and every contract's fair steps have answers while pending), `S:progress`, `V:S:noDeadEnd`, `V:S:fairness`, and the witnesses.

**Not yet supported:** mailboxes (links are channels: no run to completion), contracts with state of their own that needs a refinement mapping, partial compositions (S composes every contract), and different instances per obligation. A component's outputs on different ports are checked port by port, not in their order across ports.

### What this proves, and what it doesn't

- **Proved, for each instance checked:** every property in S and L holds of the composition of the models, as wired in the manifest. TLC explores every reachable state, so this holds for runs of any length, but only within the instance's bounds (two VMs, one forged message in flight, ...). When the composition of the contracts outgrows TLC, a group of contracts is given a contract of its own, which the group must refine (the same rule, one level up).
- **Not proved:**
  - **Larger instances:** that needs inductive invariants (_Next_).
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

## Plan

What to do next, in order; each step is a commit of its own (or two, where code and model both change: see _Keeping it correct_). This replaces the earlier plan of extending one composed `leases` model, which grew too large to check (TLC took 1 to 15 minutes per instance on 24 cores with a host per VM, and each extension multiplies that).

1. **Drop the neologisms "core" and "shell".** In the code, `Core<M>` in [mailbox.ts](../packages/core/src/mailbox.ts) becomes `StateMachine<M>`; in prose and comments, name the class (`JobVms`, `HostSession`, `HostServer`, `Pool`) or say "state machine", and say what a wrapper does (e.g. "turns its outputs into promises, I/O and timers") instead of "shell"; the "core replay" is a state machine's replay against its own model. Names only: every test, replay and check passes unchanged.
2. **Verify the `leases` components by parts** (see _Verifying the system by parts_), with the code frozen. Each sub-step is a commit; stop and revise the design where one shows it wrong.
   1. **Check the method on the smallest case.** Done, by hand: the honest `HostServer` ([host.qnt](../spec/host.qnt), unchanged) against the honest host's contract ([honest_host.qnt](../spec/honest_host.qnt)), driven by what the coordinator may send ([to_host.qnt](../spec/to_host.qnt)), with two VMs (`check:obligations`). What it showed:
      - **Quint with TLC suffices:** R, L and A as invariants, P and S as temporal implications (fairness ⇒ leads-to), V as witnesses and `always(enabled(step))`; no TLA+ modules. `quint verify` turns TLC's deadlock check off, hence the last.
      - **The cost:** R, P and L check 8,581 states of `HostServer` alone; A and S, the contracts at both ends of the channel composed, 101,600; each check takes about 5 s, most of it compiling to TLA+. The composed model checks 0.76 million states with an honest host. The contracts' composition is the larger of the two: the honest host's contract allows more than `HostServer` does (any VM's own end at any time, one message per step); contracts higher up must stay coarse, or S outgrows TLC first.
      - **Queues need no splitting** (see _The proof rule_), and a contract over the ports needs no mapping. A step per delivery can't be measured on the host, which has no mailbox: step 2.2 measures it on `HostSession` and `JobVms`.
      - **Each seeded bug fails the obligation it should:** a component that refuses, never answers, reorders its outputs, or lacks its fairness (R or P); a contract too strong (R), too weak (S), or with too little progress (S); an assumption too weak (R) or too strong (A); and the circular progress example fails both its progress and its dead-end check. Left for step 2.2, which brings mappings and the manifest: a wrong mapping, and an assumption with fairness.
   2. **The manifest and the generator,** with the manifest's checks, for that case. Done: the trial's obligations are now derived from [system.json](../spec/system.json), and `HostServer` takes its events from [host.qnt](../spec/host.qnt) itself; the same checks hold, and each seeded bug is still caught. Then the contracts, mappings, environment assumptions and obligations of `HostSession` and `JobVms`. Contracts (first drafts, to be cut to what some obligation or property uses; each assumption is what its component's neighbours' contracts promise on its ports, as safety):
      - **`JobVms`,** toward each session: a lease asked once per VM; a give-up or disposal only of what it asked; the host stopped once released. Progress: if its sessions answer each lease, then once closed it is released.
      - **`HostSession`,** toward the job: a lease's outcome reported once, only for a lease asked of it; a VM's end reported once; the requests that fail as the channel closes reported together (`rejected`), after the loss that failed them, if any; a host reported lost once, only if its ending is `Lost`; with a single VM, its end only after the host's teardown, and `unconfirmed` if that is incomplete. Toward the host: fresh ids; a disposal only of a VM leased. Progress: if the host answers each request, or its process exits once killed, each lease asked is answered.
      - **The honest host** (refined by `HostServer`): each request answered; a VM's exit reported before its disposal is confirmed. Fair: answering.
      - **Outside assumptions:** the compromised host (any message within the channel's bounds; nothing fair); the channel (FIFO, bounded, a close ends it both ways); the host process (killed, it exits, and its channel closes; fair); the pool (a turn given or refused; a host's start settles; fair), until `Pool` is a component.
   3. **Properties:** each of [leases_props.qnt](../spec/leases_props.qnt) becomes local (L, e.g. `releasedWhenDrained` and `stepsKept` of `JobVms`; `breachMakesLost` of `HostSession`; `honestReportsExitFirst` and `honestHostCleansUp` of `HostServer`) or a system property (S, e.g. `cleanIsClean`, `honestFaithfulEnds`, restated over messages and contract states), checked with each host variant; then liveness: `Leases.close()` settles against any host. Every property of `leases_props.qnt` must be accounted for, and the old composed model's mutants ([spec/mutants.json](../spec/mutants.json)) must each fail some obligation.
   4. **Replays:** each component's code against traces of its obligation R (the component with its environment assumption), the environment's messages taken from the trace (as [cores.test.ts](../packages/core/test/replay/cores.test.ts) does for `JobVms` and `HostSession` now). The wrappers between components (`Leases`, `serveHost`, channels) against traces of the components' models composed (simulated only, for this replay; it proves nothing), as the end-to-end replay ([leases.test.ts](../packages/core/test/replay/leases.test.ts), [coordinator.ts](../packages/core/test/replay/coordinator.ts)) does now. The code's mutants ([mutants.json](../packages/core/test/replay/mutants.json)) must each still fail a replay.
   5. **Retire** `leases.qnt` and its instances once 3 and 4 account for everything they checked; the obligations run with TLC in CI on every commit, each within a minute.
   - **Caller mistakes:** `cLease` after `close()` is an input `JobVms`'s contract accepts and answers with a refusal (R checks the model does, replay that `Leases.lease` rejects), not an action the model forbids.
3. **Hosts of their own, and two roles, in `job_vms` only;** the single-VM teardown (`singleVm`, `torndown`) in `host_session` only. A first attempt in the composed model is in a local git stash ("Host per VM in the composed leases model"): its pieces of `job_vms.qnt` (hosts by number, `Scope`, `startOwn`, `stopHost`, `cancelled`, `HostDropped`, `jTurnFailed`, `jHostTorndown`), of `host_session.qnt` (`singleVm`, `torndown`, `reportSingleVm`), of the properties (`oneOwnHostAtATime`, `ownVmEndsAfterTeardown`, `queuedOnlyForTurn`, `failedOwnHostStopped`, `stoppedAsItStarts`), of the scenarios, and of [mbt.mjs](../spec/mbt.mjs) (sampling in batches of 500, `model.imports` for constants naming variants) carry over; what it composed doesn't. What it found:
   - **A gap in the code:** with a host per VM, a report of its VM that the coordinator can't read (`ExitedInvalid`) ends the VM `unconfirmed`, which stops the host on purpose (`#markExited` with `singleVm` calls `#end({ stopped })`) before `#breach` can count it as lost. The job fails all the same, but the host isn't counted as lost. Fix the code (breach first) with the model frozen, then the model.
   - A host is asked to start only before the job's release: after it, `PoolJob.start` refuses; a host starting at the release may still come up, and is stopped as it starts (`HostProcess` tells its session once attached).
   - With a host per VM, a session learns of its VM's end before the job does (after the teardown): properties about a VM's end must read the session too.
4. **The lease timeout,** as a timer action of `job_vms`: a slow host counts as lost.

## Next

After the plan, in order:

1. **`VmPool` into `JobVms`,** with a model of `Slot`; then a model of `Pool`.
2. **Generate the model's types** for the replay from `quint compile --target json` (Zod schemas and an interface with one handler per action), committed and regenerated in CI, to replace the hand-written [leases-model.ts](../packages/core/test/replay/leases-model.ts).
3. **TLC in CI,** on the small instances, with Java; then **liveness** under fairness: `Leases.close()` settles against any host; every request to an honest host gets its reply.
4. **More replay configurations:**

   | Coordinator side         | Host side                                | Channel                                        | Traces        | Checks                                                       |
   | ------------------------ | ---------------------------------------- | ---------------------------------------------- | ------------- | ------------------------------------------------------------ |
   | scripted                 | real (`serveHost` with the fake runtime) | in memory                                      | honest        | the host's code when it isn't hijacked                       |
   | real                     | real                                     | in memory                                      | honest        | both sides together                                          |
   | real                     | real, in a host process                  | real (pipes, frames)                           | honest        | the same across a process boundary, in the integration tests |
   | scripted sender/receiver | —                                        | real (`frames.ts`, `ipc-channel.ts`, `rpc.ts`) | channel model | the transport, with chunk boundaries chosen by the trace     |

5. **The channel model:** a sender's messages, cut into frames, arrive as byte chunks of any size; the receiver gets each whole, once, in order, up to a close; it refuses a message over the bound from its header, and closes; an incomplete frame at close is never delivered; each side queues within its bounds (16 requests at once for a grader host, none for a sandbox host).
6. **Extend the `leases` model:** VM operations (compile, load, call, recycle) with their outcomes and output limits, grader requests, and `Slot` (a job's VMs of a role hold its slot one at a time; every slot taken is freed).
7. **Inductive invariants,** with Apalache for fixed constants and Veil for all of them, each confirmed by the other where both apply.
8. **The process pool and teardown** ([process-pool.ts](../packages/node/src/process-pool.ts), [pool-job.ts](../packages/node/src/pool-job.ts), [uid-allocator.ts](../packages/node/src/uid-allocator.ts), [cgroup.ts](../packages/node/src/cgroup.ts)), over the environment's ghost state: a uid is handed out only if no live process has it; with `process` isolation, a role's next VM is leased only once the previous one's cgroup is removed; after the pool failed, no host process starts; an unconfirmed teardown never lets a job be graded again.
9. **Test sessions and the grader protocol** ([test-session.ts](../packages/core/src/job/test-session.ts), [grade.ts](../packages/core/src/job/grade.ts), [run.ts](../packages/core/src/job/run.ts)): each planned test is recorded exactly once; an outcome the host decided overrides the grader's verdict; a VM is reused only after an ending that allows it; the maximum score doesn't depend on how far grading got.
10. **Information flow between grader, coordinator and student:** with student-controlled state labelled, nothing labelled reaches a verdict except through call replies; with `process` isolation, nothing a test's student VM did reaches a later test's VM.
11. **Trace checking of real runs:** the code logs its lifecycle events in the integration tests, and the logs are checked against the models, covering interleavings only real processes produce.

## Risks

- **The models drift from the code.** Replay runs in CI, so a change that disagrees with a model fails there.
- **Replay covers only the traces it replays,** and the shell between components is exercised, not verified: races that no sampled trace produces stay possible. Coverage checks, the shell's event log, and trace checking of real runs narrow this.
- **Quint depends on one company,** which is building a commercial product (Quint Studio) next to the open-source tools. The models export to TLA+, ITF is an open format, and our tooling doesn't depend on Quint's libraries.
- **Tool bugs:** pinned versions, and results confirmed by a second backend.
- **The environment assumptions are assumptions:** the image smoke tests check those they can; the rest are stated where the models use them.
