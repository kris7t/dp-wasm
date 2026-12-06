# Architecture

This system grades programming assignments by running student code in WebAssembly language runtimes. It starts with Elixir on [Popcorn](https://popcorn.swmansion.com/) and adds SWI-Prolog next. It runs as a batch CLI now; later it should also run as a REST service and as an in-browser pre-submission check, for example in a Moodle LTI tool.

The design is based on a proof of concept; its measurements, the attacks that were tried and the integration pitfalls are summarized in [Proof-of-concept findings](#proof-of-concept-findings).

## Requirements

1. **Untrusted submissions:** a student uploads one source file as text. Everything derived from it, including compiling it, runs sandboxed.
2. **Compile once:** the submission is compiled once in a sandbox. The resulting artifact is loaded into the **VM of every test case**: a fresh one, or that of the test before, reset or as it was (see [isolation](#isolation)).
3. **Test cases:** a test case can make several calls into the same VM, which interactive or stateful assignments need. Each test case has its own time limit.
4. **Graders** are written in the assignment's language for now and run in their own VM, never in the student's VM. JS/TS graders that exchange JSON-serialized terms come later.
5. **Resource limits are enforced by the host**, not by the language runtime: time, memory, output size and message size. Prolog's own limits can be changed by student code, so they don't count.
6. **Batch grading:** grade many submissions in one run, such as a folder of files, with bounded parallelism. A REST API comes later.
7. **Browser mode** (not implemented yet, but the design must not rule it out): public test cases run in the student's browser before submission, and hidden test cases run on the server afterwards.
8. **Language-agnostic core:** adding a runtime means writing an adapter plus small support libraries in that language. The core does not change.

## Concepts

| Term           | Meaning                                                                                                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Runtime**    | A language implementation compiled to Wasm (Popcorn/BEAM, swipl-wasm), plus its **adapter**.                                                                                            |
| **VM**         | One running instance of a runtime in its own worker thread or threads. It is killable at any moment with `Worker.terminate()`. A VM is used for exactly one purpose and then discarded. |
| **Role**       | Either _student_ (runs untrusted code) or _grader_ (runs trusted grader code on untrusted data).                                                                                        |
| **Artifact**   | The output of compiling a submission, e.g. `.beam` binaries. It is opaque to the core, **untrusted**, and only ever loaded into student VMs.                                            |
| **Assignment** | A manifest plus grader scripts, each public (may be shipped to browsers) or hidden.                                                                                                     |
| **Job**        | Grading one submission against one grader: compile, then run the grader, which runs test cases.                                                                                         |
| **Test case**  | A named unit opened by the grader. It gets a student VM with the artifact loaded, a cumulative execution budget and a maximum score.                                                    |
| **Call**       | One request from the grader to the student VM within a test case. Its payload is a serialized term.                                                                                     |

## Components

```mermaid
flowchart LR
  subgraph trusted["Coordinator (trusted)"]
    Q[Job queue] --> S[Scheduler]
    S --> R[Test-case router]
    R --> RES[Result aggregation]
  end
  subgraph gp["Grader host process (one per job)"]
    G1[grader VM]
  end
  subgraph sp["Sandbox host process (one per job; untrusted, --permission, cgroup)"]
    A[artifact] --- W1[student VM]
  end
  G1 <-- grader protocol --> R
  R <-- call payloads (opaque bytes) --> W1
```

- **Coordinator:** runs trusted TypeScript. It owns the job queue, the scheduler, the pools, the resource limits and the result schema. It routes grader requests to student VMs, and it is the only component that decides a test's status.
- **Host processes (Node):** child processes that run VMs, one VM at a time, booted when it is leased. **Each job gets a host process of each kind to itself**, killed when the job ends, so whatever happens in one can only affect that job.
  - **Sandbox hosts** run a job's student VMs: its compilation, then the VMs of its tests. They keep the compiled artifact, which never leaves the process. They are untrusted, run under the Node permission model, are confined by a cgroup when one can be delegated, and run as an unprivileged user when the coordinator can switch users.
  - **Grader hosts** run a job's grader VMs. They are separate from sandbox hosts, so a student who manages to crash a process can't take a grader down with it.
  - The pool starts a job's processes when it first needs them, and caps how many jobs have processes at once. A process that misses heartbeats is killed.
- **Runtime adapters:** start a runtime in a worker, and implement compile, load and call. They also provide the in-language support libraries: the student-side stub and the grader library.

In **browser mode** the coordinator, adapters and VMs run inside the page. VMs run in Web Workers instead of host processes, and only the public grader is ever sent to the browser.

## Grading a submission

1. **Compile.** Lease a fresh student VM and call `compile(source)` under the compile deadline. The result is an artifact plus diagnostics, or diagnostics only; the artifact stays in the job's sandbox host process, and the coordinator only gets a reference to it. If compilation fails, the job ends with `compile_error` and no grader runs.
   - Discard the VM afterwards.
   - Compile-time code runs here and only here: macros and module bodies in Elixir, directives in Prolog.
2. **Run the grader's tests.** Each grader is compiled once per assignment, before any job (`compileGraders`; a grader not compiled ahead is compiled in a grader VM of its job first): its compile-only files, its included files, then its script as the body of a module. The script's top level runs then, once: it decides the tests, e.g. computing expected answers with a reference solution from the compile-only files, and registers them. Compiling yields the grader and its plan: the tests' names, maximum scores and timeouts, so the coordinator knows every test before any runs, and the grader's minimum score, checked with them: a compiled grader keeps the minimum it was checked with, so a verdict never compares scores against one its tests weren't checked with. For each test of the plan, in order, the job runs the test in a grader VM with the compiled grader loaded: the grader's first test in a fresh VM, and each later one in a fresh VM or that of the test before it (see [isolation](#isolation)). A grader that fails or times out in a test fails that test only, and the next one still runs, in a fresh VM; and every planned test is recorded, also one that couldn't run (as `error`), so the maximum score doesn't depend on how far grading got. Compile-only modules are not part of the compiled grader. A grader that doesn't compile stops the batch, since that is the assignment's fault. The compiled grader is trusted, being built from the assignment's code alone, so unlike a submission's artifact it can be loaded into any grader process. The grader learns about the submission only through calls in its tests: anything else the student VM could report about itself is forgeable. The job runs the graders selected for it, in order, each in VMs of its own; only their tests make up the score.
   - <a id="isolation"></a>**Isolation** decides how a job's tests are kept apart, for student and grader VMs each (`isolation` in the manifest, `--student-isolation` and `--grader-isolation` in the CLI). Reusing a VM saves booting one per test (about 0.6 CPU-seconds), which dwarfs a test that runs for milliseconds.
     - `vm` (the default for student VMs): each test gets a fresh VM. A reset leaves some state behind (below), which honest code may keep too, e.g. a cache in a persistent term.
     - `reset` (the default for grader VMs): a test runs in the VM of the test before it, once that VM undid what the test left behind; or in a fresh VM, where the runtime can't reset one. A Popcorn VM runs its tests under an Erlang group leader of their own, which the processes they start inherit, and all of these are killed (as OTP does with an application's processes when it stops), taking their ETS tables and registered names with them; modules defined since are deleted, so a student VM loads the submission again, and checks it again, for its next test; and the application environment is restored. Persistent terms, ETS tables handed to processes that were there before, applications started, files written to the VM's in-memory file system and atoms are not undone: these only matter to code that keeps state on purpose. Graders are trusted and submissions are not, but the reset is only meant to clean up after honest code: a submission can keep state on purpose whatever the isolation (see below).
     - `none`: a test runs in the VM of the test before it, as that test left it, e.g. for a runtime that boots slowly and can't reset.

     The VM of a test that failed (the VM crashed, exceeded its output limit or timed out, the grader timed out, failed or left the test open, or the test ended with a call still running) is never reused, nor one whose reset failed, so tests can't count on what the tests before them left behind. A reused student VM that stopped before the test could load the submission is replaced by a fresh one. Each test gets its own output limit and execution budget, and reports its own output and student VM time. Compiling the submission always gets a VM of its own, and a job's VMs serve only that job.

     Even `vm` keeps a job's tests apart only as long as Wasm and the worker threads do: the tests' VMs share the job's sandbox host process, which the threat model assumes student code may take over. Where tests must be independent of an adversarial submission, e.g. because a test shows it an answer a later one asks for, a mode starting a host process per test would be needed; there is none yet, as the artifact never leaves the process that compiled it.
3. **Run a test case.** In its grader VM, the test:
   - sends `beginTest`, and the host leases a student VM (or reuses that of the job's previous test) and loads the artifact under the load deadline;
   - makes any number of `call`s, including stream pulls, all routed sequentially to that VM and charged to the same cumulative execution budget;
   - sends `endTest` with its verdict and feedback, and the host discards the VM. Unless the host already decided the outcome, the verdict decides: `pass` is `passed` with the full score, `fail` is `failed` with none, and `score` is clamped to `[0, maxScore]`, rounded to a micropoint and `passed` only if it is then the maximum. The verdict isn't inferred from the score, so a zero-point test passes or fails too. Scores are exact to a micropoint, a millionth of a point: declared ones (`max_score`, a required score, `minScore`) may have at most 6 decimal places, computed ones are rounded to one (so `1 - 0.9` scores `0.1`), and the report shows them so. Scores are summed and compared as integers of micropoints, so floating-point rounding never decides a verdict.
   - or sends `endTest` with a `grader_error` outcome: the grader failed in the test, e.g. with an exception other than a failed assertion (see Elixir below). Unless the host already decided the outcome (a student timeout or crash, which may well be why the grader then failed), the test is `grader_error` with no score: a mistake to fix in the grader, not in the submission.
4. **Timeouts.**
   - If the student execution budget runs out, the adapter kills the student VM. The pending call and any later calls in that test return `timeout`. The grader can still attach feedback.
   - The grader's wall-clock budget runs from `beginTest` until `endTest`, including VM setup and student calls. The manifest sets the default and each test can override it. On expiry the coordinator stops the test's grader VM, records the test as `grader_timeout` unless the host already recorded a student failure, and moves on to the next test.
5. **Finish.** The host aggregates the test records into the result.
   - A test the grader leaves open, or doesn't run, is recorded with status `error`. The job status `grader_error` is only for a grader that doesn't compile, which can only happen when it isn't compiled ahead; a grader failing in a test is that test's status.
   - **The maximum score** is the selected graders' planned total when they were compiled ahead (as `dp-grade` does), so it doesn't depend on how far grading got: a submission that doesn't compile is 0 of all of them.
   - When the overall job wall-clock deadline expires during grading, the open test and the tests not run yet are recorded with status `error` ("Grading timed out."). So are the tests not run yet when grading stops early for any other reason, e.g. when a host process is lost a second time (see below), with the job's `error` telling why.
   - **Losing a host process** (it died, stopped answering, sent an invalid message, or took longer than the lease timeout, 60 s, to start and hand out a VM) is never charged to the submission directly: it may be the infrastructure. The job is abandoned in whatever phase it was and graded again from scratch on fresh host processes, and `retried` records which host processes were lost and why. Losing a host again makes it an `infrastructure_error` for review. Waiting for a job's turn is not a lost host: it is bounded only by the job deadline, and running out of job time while waiting is reported like any job timeout during grading, and as an `infrastructure_error` before compilation.

Tests within a job run one after another, because the grader is sequential. Different jobs run in parallel, as many as the pool allows (`dp-grade -j`).

### Grader protocol (grader VM → host)

The protocol is language-agnostic. Elixir implements it in the `Sandbox` module. The planned Prolog library is `library(grader)`.

| Request                                                               | Reply                                                                                               |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `beginTest {name, maxScore, required?, timeoutMs?, graderTimeoutMs?}` | `{testId}` \| error                                                                                 |
| `call {testId, payload}`                                              | `ok {payload}` \| `timeout` \| `crashed` \| `output_limit` \| `protocol_error` \| `invalid {error}` |
| `endTest {testId, outcome, feedback?}`                                | `ok` \| error                                                                                       |

- **`outcome`** is the grader's verdict: `{kind: "pass"}`, `{kind: "fail"}`, `{kind: "score", score}`, or `{kind: "grader_error", error}`.
- **`required`** is what the test must achieve for its grader to pass: `true` for a `passed` status, or a score from above 0 to `maxScore`. Like the other fields of `beginTest`, it must match the grader's compiled plan.

- **Language-level errors are part of the payload.** An exception raised by student code is encoded by the student-side stub in the runtime's codec, e.g. `{:error, {:raise, "ArgumentError", msg}}` in ETF. Like any payload, it is untrusted data.
- **Student VM output** goes through the runtime's standard streams. The host records it as optional `stdout` and `stderr` fields in the compilation and test results. Each student VM has one combined UTF-8 byte budget (`limits.outputSize`, 64 KiB by default). If a VM exceeds its budget, the host keeps the prefix that fits and kills the VM (`output_limit`).
- **`invalid`** reports grader mistakes, such as a call to a test that is not open or an oversized payload.
- **The student execution budget** runs only while the adapter waits for the student VM to answer a request. The adapter tracks and enforces it with a monotonic clock outside the VM. In Popcorn this interval includes the worker bridge and serialization inside the VM. Grader work, coordinator round trips, and the adapter's base64 conversion are outside that interval. Each request can use the time left in the test's budget.
- **The host accepts grader requests only from grader-role VMs.** The grader library may be present in the student bundle; any protocol messages coming from student VMs are ignored, and a sandbox host process that sends the coordinator any request at all is killed.

### Payloads and codecs

- **The core never decodes payloads.** It only enforces size limits.
- **Each runtime declares the codecs it supports:**
  - `etf` for Popcorn: Erlang external term format;
  - `prolog-text` for swipl: `write_canonical/1` output, read back with `read_term/3`;
  - later `json`, with a mapping defined per runtime, for JS/TS graders.
- **The runtime determines the codec.** The student-side stub and the grader library ship with the runtime's adapter and use its native codec, so assignments don't name one. Once graders can run in a different runtime from the submission (JS/TS graders), a grader's runtime will select the codec: native for the submission's runtime, `json` otherwise.
- **The grader decodes student data defensively.** For BEAM this means the transfer encoding of the student-side contract plus `binary_to_term(bin, [:safe])`, without compression. The grader checks the whole term with primitive operations before it restores anything: raw atoms, pids, ports, references and funs can only come from a forged stub and are rejected. Restoring never dispatches on student data, and a struct is restored only for an allowed module with exactly its keys (see [Transferring values](#student-side-contract)), so a reply can't make the grader run a protocol implementation of the student's choosing. For Prolog it means size limits and no cyclic terms.

## Security model

| Zone        | Code                        | Data                         | Isolation                                                                                 |
| ----------- | --------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------- |
| Coordinator | trusted                     | metadata and opaque payloads | normal process                                                                            |
| Grader VM   | trusted (assignment author) | untrusted (student replies)  | Wasm + the job's grader host process                                                      |
| Student VM  | **untrusted**               | untrusted                    | Wasm + worker thread + the job's sandbox host process (permission model, optional cgroup) |

- **Wasm is the primary sandbox.** A VM can only reach its imports. However, those imports are general-purpose runtime glue and were not designed as a capability set. The proof of concept found two hazards:
  - **Popcorn's `run_js`** is always callable from Elixir and makes the host evaluate a JS string. The host must override it, and the process should also run with `--disallow-code-generation-from-strings`.
  - **Emscripten's socket emulation** is linked in and implemented on top of `WebSocket`.
- **Defense in depth:**
  - Sandbox hosts run with `--permission`: no filesystem writes, reads limited to the runtime assets, no network (denied by the permission model since Node 25; host processes refuse to start on an older Node, or unless the permission model is on and denies it, since older versions answer the permission check for an unknown scope in the negative too), no child processes, no addons and no eval.
  - Worker scopes have their network APIs deleted.
- **Node's permission model is not a boundary.** Node describes it as a seat belt against trusted code's mistakes, with no guarantees against malicious code. [Node.js permissions](https://nodejs.org/api/permissions.html) So the operating system provides the boundary around host processes: unprivileged users, cgroups, and, in the container, separate namespaces (`--network none`), seccomp and AppArmor. Real submissions need confinement and separate users (`--confine cgroup --sandbox-user required`, the image's defaults); `auto` is for development.
- **A submission may only define new modules:** none the VM already has (the standard library, Popcorn, the student-side stub) and none in the sandbox's namespaces (`DpPopcorn`, `Sandbox`, `DpGrader`, `Popcorn`), which is a compile error. It is checked from the source before compiling (redefining, say, `Enum` would break the compiler), after compiling, and when each test's VM loads the submission; only that last check, in a fresh VM, runs before any of the submission's code, and can't have been tampered with. This isn't a security boundary, since running code can load anything into its own VM, but nothing of the runtime is replaced before the submission runs, and accidental clashes are reported.
- **Everything leaving a student VM is untrusted**, including the stub itself: student code can redefine it. So:
  - The host validates the shape and size of each reply and enforces all deadlines with its own clocks.
  - The grader library decodes defensively.
- **New runtimes must be audited for host-reaching imports and filesystem setup.** For swipl-wasm, verify that it uses an in-memory filesystem (not `NODEFS` or `NODERAWFS`) and that `shell/1` and `process_create/3` have no effect.

### Coordinator–host channel

The coordinator talks to each host process over a pair of pipes: it writes to the host's stdin and reads from file descriptor 3. Each message is a 4-byte big-endian length and that many bytes of UTF-8 JSON, with byte arrays as base64.

- **Why not Node's built-in IPC:** Node buffers and deserializes each IPC message in its internals before handing it over, with no size limit, so a compromised host process could make the coordinator allocate without bound. With `serialization: "advanced"`, V8 deserialization of untrusted bytes adds amplification, e.g. a few bytes describing a sparse array with billions of elements.
- **Why two pipes:** stdout is avoided because stray runtime logging there would corrupt the stream. A single socket on fd 3 is avoided because host processes may not use `node:net` under the permission model of Node 25 and later; `fs` streams on a descriptor are allowed.
- **Bounded on the coordinator's side:** a host process can make the coordinator hold only so much. Besides the size of each message (see [resource limits](#resource-limits)), a grader host process may have at most 16 requests served at once, and a sandbox host process none. Replies are not queued without bound for a host process that doesn't read them: outgoing messages may wait behind the one being written up to twice the largest message a host process may send. A host process that breaks either limit, or requests a method the coordinator doesn't serve, is killed, like one that sends an oversized or invalid message.
- **Portability:** extra stdio pipes are supported by Node on all platforms (on Windows, the same way it passes its own IPC channel), but only Linux is tested.

### Resource limits

| Resource                                  | Enforcement                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Student VM time per test                  | Cumulative elapsed time at the runtime boundary, enforced by the adapter with `Worker.terminate()`                                                                                                                                                                                                                                                                                                                                                          |
| Wall time per test, load, compile and job | Host deadline, then `Worker.terminate()`, then SIGKILL of the host process as a backstop                                                                                                                                                                                                                                                                                                                                                                    |
| Memory per VM                             | Maximum size of the Wasm linear memory, set by the host when the runtime starts (Popcorn `maxMemory`; for swipl, a custom `WebAssembly.Memory` with a `maximum`). Exactly as configured: a limit the runtime can't take is refused when the assignment loads (Popcorn: 64 MiB to 2 GiB, in whole MiB), and when a VM boots                                                                                                                                  |
| Memory per host process                   | cgroup `memory.max` = 2 × (Wasm maximum + overhead of 320 MiB) + 128 MiB, no swap, `memory.oom.group` (when confined; see below). A disposed VM frees its memory only after its threads end, while the next one already runs, hence two VMs                                                                                                                                                                                                                 |
| Processes and threads                     | cgroup `pids.max` (when confined)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| CPU                                       | One VM per host process; BEAM runs with one scheduler (about one core). When confined, a `cpu.max` quota per job, shared by its two host processes (`--job-cpus`, default 2), and `cpu.weight` 400 for the coordinator (see below)                                                                                                                                                                                                                          |
| Output and payloads                       | Truncated or rejected by the host process before they reach the coordinator (replies by `payloadSize`, output by `outputSize`, diagnostics and feedback to fixed counts and lengths). Compiled submissions never reach the coordinator; their size is checked against `payloadSize` all the same. Compiled graders, which may embed precomputed answers, are checked against `graderArtifactSize`                                                           |
| Coordinator memory                        | The CLI reads at most `submission.maxSize` + 1 bytes of a submission. Messages from host processes are length-prefixed; one longer than the most a host process of its role keeping to the limits sends (only grader host processes send compiled graders) is refused from its header, and that host process is killed. Requests from host processes and replies queued for them are bounded too (see [Coordinator–host channel](#coordinatorhost-channel)) |

Popcorn's BEAM runs with `+Mea min`, allocating with `malloc`. Its own allocators would take large blocks, such as process heaps, from Emscripten's `mmap`, which never frees a block once shrunk: a VM reused for test after test would run out of linear memory.

### cgroup confinement

The pool confines each sandbox host process in its own cgroup v2, written directly through the cgroup filesystem; there is no dependency on systemd or helper binaries.

- **Availability:** `auto` (the default) uses cgroups when the coordinator's cgroup is writable, has the memory and pids controllers, and contains nothing but the coordinator and its ancestors (e.g. `npm`, a wrapper shell, a container's init). Elsewhere it runs unconfined: on Windows and macOS, in a desktop session's shared cgroup, or in a container with the usual read-only cgroup mount. `cgroup` makes confinement mandatory; `none` turns it off.
- **Setup:** the coordinator and its ancestors move into a `dp-wasm-coordinator` leaf, because cgroup v2 forbids processes in a cgroup that delegates controllers. Each job gets a `job-*` child with its CPU quota, and each of its host processes a child of that with its memory and pids limits; a host process is moved there before it receives any work. The job's cgroup is removed after its host processes'.
- **Getting a delegated cgroup:** on systemd hosts, `systemd-run --user --scope -p Delegate=yes dp-grade …`. In a container, its private cgroup namespace must be writable, see below.
- **OOM preference:** the exec helper raises its own `oom_score_adj` to 1000 before starting Node, including when `auto` falls back without Landlock. Raising one's own score needs no privileges. If memory runs out outside the host cgroup, the kernel prefers to kill a host process.
- **CPU:** student code is timed by the wall clock, so it must not compete for CPUs. Starting a VM takes about 0.6 CPU-seconds on about four cores (the BEAM's threads and Emscripten's per-thread initialization), and when VMs started next to running ones, student code got 2–3× slower even with `-j 1`, and up to 5× under a container's CPU quota. So a host process runs one VM and boots nothing ahead, and each job gets a CPU quota (`cpu.max`) shared by its two host processes, which take turns: the grader waits while the student VM runs, and the other way around. With `jobs` × `jobCpus` below the CPUs available (some are left for the coordinator), jobs don't slow down each other's student code: on 4 CPUs, a test of about 130 ms of student code took a median of 147 ms at `-j 3 --job-cpus 1`, against 136 ms alone. The quota's period is 10 ms rather than the kernel's 100 ms: within a period a job may use its quota on all CPUs at once, so a booting job's bursts are kept short. A container's own CPU quota (`docker run --cpus`) has the same problem on a larger host: threads run on all of the host's CPUs until the container's quota is spent, then all of them wait, so keep the jobs' quotas below it. A job's quota slows its VM boots: with 1 CPU a boot takes about 0.6 s, with 2 about 0.3 s.
- **Configuration:** `--confine` and `--sandbox-user`, or the `DP_WASM_CONFINE` and `DP_WASM_SANDBOX_USER` environment variables (flags take precedence), so that a container image can make both mandatory (`cgroup`, `required`) and fail at startup when they can't be provided.

### Sandbox users

When the coordinator runs on Linux as root with `CAP_SETUID` and `CAP_SETGID` (e.g. in the container image), **each host process runs as an unprivileged user of its own**. A submission that escapes the sandbox then can't signal or trace the coordinator, the graders or other jobs' processes, nor write the cgroup files to lift its limits.

- **Where uids come from:** a dedicated range, 2000000000–2000999999 by default (`--sandbox-user <first>-<last>` picks another). The ids needn't exist in `/etc/passwd`; the default is a high, unusual block because outside a container these ids are the host's. Fixed users per role (`<uid>[:<gid>],<uid>[:<gid>]`) are possible too, also off Linux. The installation must be readable by these users.
- **Never root:** host processes never run as root, whatever the setting. A coordinator running as root (by its real or its effective uid) that can't give them users of their own (no `CAP_SETUID`, or off Linux without fixed users) refuses to start. As a backstop, a host process that finds itself running as root refuses to serve VMs.
- **Checked settings:** the settings are validated the same way whether they come from a flag, the environment or an embedding service's options: ids from 1 to 2³¹ − 1, ranges in order, and different users for students and graders.
- **When a uid is free:** it is handed out only if
  - no pool of this coordinator has it (one record, shared by all pools, since their ranges may overlap), and
  - no process in `/proc` has it. This catches processes the coordinator doesn't know about, e.g. ones a crashed coordinator left behind.
- **When a uid is given back:** once its process is gone. If the process was in its cgroup, that is when the cgroup has been emptied (`cgroup.kill`, so nothing an escaped submission forked remains) and removed; otherwise, when the process has exited.
- **The `/proc` check fails closed:** if it can't see every process, no uid is handed out and the host process doesn't start. It requires that
  - the top mount at `/proc` is a proc filesystem without `hidepid`, which hides other users' processes (the top mount is found by mount and parent ids; a stack that isn't a single chain is refused), and
  - every process's status can be read: only a process that exits during the scan may be skipped, while a permission error or running out of file descriptors fails the check.

  Containers and ordinary hosts meet both. Only Linux has `/proc`, so uid ranges are Linux only.

- **Several coordinators:** coordinators in separate containers can share the default range, since they don't see each other's processes (separate PID namespaces). Coordinators side by side on one host need disjoint ranges: both could pick the same free uid at once.
- **Exhaustion:** if every uid of the range is in use, a host process can't start, and whatever was set up for it is released.

### Ownership and cleanup

- **One teardown per host process:** a host process owns its user, its cgroup and the process itself, each registered for release as soon as it is acquired. Whatever ends it (its exit, a failed start, a kill, the pool closing) runs one teardown, in reverse order:
  1. stop the process, waiting up to 5 s for it to exit;
  2. kill whatever is left in its cgroup, and remove the cgroup;
  3. give its user back once nothing of the process can remain (see above), which may be after the teardown.

  A kill during startup stops the start at its next step, which then unwinds what it acquired. Closing the pool waits for every teardown. An acquisition either succeeds or leaves nothing behind, e.g. a cgroup whose limits can't be set is removed again.

- **Stopping:** SIGINT and SIGTERM make the coordinator close its pools, which runs every teardown, and then report the results it has (see the README). It handles them itself, not least because in the container it is PID 1, which the kernel delivers no signal to that it doesn't handle: `docker stop` would otherwise wait for its timeout and kill the container. Host processes ignore SIGINT, which a terminal's Ctrl+C sends to the whole process group, so that the coordinator, not the signal, stops them; they exit when their channel to the coordinator closes in any case.
- **Startup sweep:** acquiring the cgroup delegation removes sandbox cgroups an earlier coordinator left behind (killed or crashed), killing whatever is still in them. Sandbox cgroups are named after their coordinator's pid, so a leftover is one whose coordinator is gone, or one with this coordinator's own pid (a restarted container). Cgroups that can't be removed are reported; their processes keep their uids, since the `/proc` check sees them.
- **One owner per process:** the cgroup delegation and the record of uids handed out exist once per coordinator process, shared by all its pools, so the sweep runs before any pool has a cgroup and cgroup names stay unique. Worker threads share the process's pid but not this state, so only pools on the main thread are confined: a service embedding the grader must create all its pools there. Elsewhere, `auto` runs unconfined, `cgroup` fails and uid ranges are refused. The package exports only the pool, not its parts, so nothing can bypass this.

### Container image

The [Dockerfile](Dockerfile) builds a distroless Node image (about 240 MB). It requires cgroups (`DP_WASM_CONFINE=cgroup`), distinct sandbox users (`DP_WASM_SANDBOX_USER=required`), and Landlock (`DP_WASM_LANDLOCK=required`).

- **The problem:** Docker gives containers a private cgroup namespace on cgroup v2 hosts, so a container only sees its own subtree, but it mounts it read-only unless the container is privileged. `--privileged` is not an option: it grants every capability and every device.
- **The entrypoint, `dp-wasm-init container-init`** ([docker/init](docker/init), a small static Rust binary):
  1. if cgroups are wanted (`DP_WASM_CONFINE` is not `none`), the runtime mounted the container's cgroup namespace read-only, and the container has `CAP_SYS_ADMIN`, remounts it read-write and, if the container runs without AppArmor confinement (as it has to for the remount), has AppArmor apply the runtime's default profile again at the next exec: the one named by `DP_WASM_APPARMOR_PROFILE` if set, else `docker-default` (Docker, tried by name), else the newest loaded `containers-default-*` (Podman; its name carries a library version, so it is looked up in the profile list, mounting securityfs briefly), refusing to run if none can be applied; otherwise it does neither and leaves the runtime's AppArmor setting alone (runtimes that mount cgroups read-write themselves, e.g. a suitably configured Kubernetes pod, need no remount; a container without `CAP_SYS_ADMIN` runs without privileges, and the grader decides whether it can do without cgroups);
  2. drops every capability the grader doesn't need from all capability sets, including the bounding set and the ambient set, in any case: the coordinator keeps only `CAP_SETUID` and `CAP_SETGID` (to run host processes as unprivileged users) and `CAP_KILL` (to stop hung ones), if the container has them. As root it owns the cgroup and image files, so it needs no other capability; in particular not `CAP_SYS_ADMIN`, nor the rest of Docker's default set (`CAP_DAC_OVERRIDE`, `CAP_CHOWN`, `CAP_NET_RAW`, …);
  3. executes Node.

- **The worker launcher, `dp-wasm-init sandbox-exec`**, runs as the sandbox user. It raises its OOM score, closes inherited descriptors above the coordinator channel on fd 3, and sets `no_new_privs`. It applies Landlock when enabled and installs a seccomp filter before executing Node in the same process. The filter limits new sockets to Unix sockets and denies `io_uring` setup, which can create sockets. It also denies `ptrace`, cross-process memory access through `process_vm_readv` and `process_vm_writev`, and descriptor duplication through `pidfd_getfd`. These protections apply to both kinds of host and are inherited by their worker threads.
- **Landlock** allows reads of runtime assets and selected system paths outside `/work` and denies file creation and content writes. ABI 6 and later also restrict signals and abstract Unix socket connections to the worker's domain. The coordinator queries the kernel ABI with `dp-wasm-init landlock-probe` and checks that Node starts through the helper. `DP_WASM_LANDLOCK=auto` permits fallback when the helper is unset or the runtime reports that Landlock is unavailable. A configured helper still applies the other launch restrictions when Landlock is unavailable or disabled.

  The coordinator and the host processes therefore run under Docker's usual AppArmor confinement (verified: `docker-default (enforce)`), the coordinator with only the three capabilities above (`CapEff` and `CapBnd` 0xe0), host processes as unprivileged users of their own with no capabilities at all. Removing capabilities from the bounding set needs `CAP_SETPCAP`, which is part of the default set; when dropping all capabilities, add back `SYS_ADMIN` and `SETPCAP` for cgroups, and `SETUID`, `SETGID` and `KILL` for the coordinator.

- **What `docker run` needs:** `--cap-add SYS_ADMIN` for the remount, and `--security-opt apparmor=unconfined` on hosts with AppArmor, whose `docker-default` profile denies mounts. The default seccomp profile is fine. Without them, the helper explains what is missing and grading fails; `-e DP_WASM_CONFINE=auto` runs without cgroups instead, keeping the other layers and the OOM preference. That mode needs no privileges: with `--cap-drop ALL`, add back only `SETUID` and `SETGID` (to run host processes as unprivileged users) and `KILL` (to stop a hung one; otherwise host processes are stopped by closing their channel to the coordinator, on which they exit).
- **What remains different from a default container:** only the helper's first steps run with `CAP_SYS_ADMIN` and without AppArmor, and the container's own cgroup subtree is writable by its root user (the coordinator). Student code runs as an unprivileged user and can't write it.
- **Compared to running on the host:** the container adds a separate filesystem (the image plus read-only mounts), separate PID and network namespaces (`--network none` works, since nothing needs the network), seccomp, AppArmor, and container-wide limits. On the host, an escape from the Wasm sandbox and Node's permission model would act as the operator's user, with their files and network.

Popcorn VMs take about 0.2 s and 0.6–0.75 CPU-seconds to start; the first in a host process also compiles the runtime, about 0.3 s and 1.1 CPU-seconds. Each VM is a Popcorn worker plus 8 Emscripten pthreads, each a Node worker thread with an isolate of its own, so the shim shares the compiled module among them: V8 would otherwise compile it and optimize its hot code again for every VM. Each test waits for its VMs to boot, but that keeps student code from competing with boots for CPUs (see [cgroup confinement](#cgroup-confinement)).

## Browser mode

- The coordinator core, the protocol and the adapters are **environment-agnostic TypeScript**. They use only Web APIs available in both browsers and Node: `Worker`, `MessageChannel`, structured clone, `fetch`, `WebAssembly`, `AbortSignal`, `TextEncoder` and `crypto.subtle`.
- Node-specific code (host processes, the permission model, the filesystem, the `worker_threads` shim) lives in separate packages. ESLint and per-package tsconfigs enforce this split.
- Adapters load their assets from a base URL: a `file:` URL in Node, an `https:` URL in the browser.
- **The browser host runs everything in the page:** grader and student VMs in Web Workers, with limits enforced through Wasm memory caps and `terminate()`.
  - The security concern there is _integrity_, not host safety, so browser results are advisory and never feed grades.
  - The hidden grader never leaves the server.
- **Popcorn needs `SharedArrayBuffer`**, which requires cross-origin isolation (COOP/COEP headers). Inside a Moodle iframe that would require Moodle to be isolated too. The LTI tool should therefore launch in a new window, or use a runtime that doesn't need threads (swipl-wasm is single-threaded).

## Assignments and results

An assignment is a directory; [examples/fib](examples/fib) is a complete example.

```
examples/fib/
  assignment.json      # runtime, limits, submission constraints, graders
  public.exs           # grader with public test cases (may be shipped to browsers)
  hidden.exs           # grader with hidden test cases (server only)
  lib/fib_checks.ex    # support code included by both graders
  lib/fib_reference.ex # reference solution, compile-only: computes expected answers
```

```jsonc
{
  "runtime": "popcorn",
  "submission": { "fileName": "solution.exs", "maxSize": "100 kB" },
  // Every limit is optional; these are the defaults.
  "limits": {
    "compileTimeout": "10s",
    "loadTimeout": "5s",
    "testTimeout": "2s", // cumulative student VM request time; beginTest may lower it
    "graderTimeout": "15s", // default grader wall time per test; beginTest can override it
    "graderCompileTimeout": "1m", // compiling a grader, once per assignment, with what its top level computes
    "jobTimeout": "2m",
    "memory": "256 MiB", // one the runtime takes: Popcorn 64 MiB to 2 GiB, in whole MiB
    "graderMemory": "512 MiB",
    "outputSize": "64 KiB",
    "payloadSize": "1 MiB", // a call payload or reply, or a compiled submission
    "graderArtifactSize": "16 MiB", // a compiled grader, with what its top level computes
  },
  // How tests are kept apart in student and grader VMs: vm, reset or none (see Isolation).
  "isolation": { "student": "vm", "grader": "reset" },
  // For every grader: its files come before each grader's own (a file may be listed only once for a
  // grader), and its minimum score is each grader's unless it sets its own, or null for none. Its
  // included files are part of every grader, so they are as public as the most public one.
  "allGraders": {
    "include": ["lib/fib_checks.ex"],
    "compileOnly": ["lib/fib_reference.ex"],
  },
  // A job runs a selection of these (by default all, in this order).
  // Visibility only controls confidentiality, not scoring; a grader is hidden unless it says otherwise.
  "graders": [
    // `include`: support files compiled in order, before the grader script, into the compiled grader.
    // `compileOnly`: files compiled first and used only while the grader compiles (e.g. a reference
    // solution computing expected answers); not part of the compiled grader, which must not call them.
    // `minScore`: what the grader's tests must score together for it to pass (see Verdicts), in points
    // or as a percentage of the grader's maximum, e.g. "40%", with at most 6 decimal places.
    {
      "name": "public",
      "file": "public.exs",
      "visibility": "public",
    },
    {
      "name": "hidden",
      "file": "hidden.exs",
      "visibility": "hidden",
      "minScore": "40%",
    },
  ],
}
```

**Which graders count is the caller's choice, not the manifest's.** Some courses give points for public tests, others only use them as a pre-submission check. A job therefore runs an explicit selection of graders and scores exactly their tests (`dp-grade -g hidden`; later, the server would run `public` for a pre-submission check and the graders that count for the final grade). `visibility: "public"` only means the grader may be shipped to browsers, together with its included files, those for all graders too; code only hidden graders need belongs in files only they include. A grader without `visibility` is hidden, so that none is published by omission.

The manifest, the grader protocol and the results are defined as zod schemas in `packages/protocol`. Each schema and its inferred type share a name. Manifest timeouts accept `ms` duration strings rounded to whole milliseconds or integer milliseconds. Size limits accept SI sizes such as `"100 kB"`, IEC sizes such as `"64 KiB"`, or integer bytes. [ms](https://github.com/vercel/ms), [bytes-iec](https://github.com/Saevon/bytes.js)

A job produces this result; the host owns the schema:

```ts
interface JobResult {
  submission: string;
  status: "graded" | "compile_error" | "grader_error" | "infrastructure_error" | "input_error";
  error?: string; // for grader_error, infrastructure_error and input_error (unreadable)
  retried?: string; // why the job was graded again (a host process was lost)
  compile: { ok: boolean; diagnostics: string[]; stdout?: string; stderr?: string };
  log?: string; // grader VM output, for assignment authors
  tests: {
    grader: string; // e.g. "public" or "hidden"
    name: string;
    status:
      | "passed"
      | "failed"
      | "timeout"
      | "grader_timeout"
      | "crashed" // the student VM crashed, or exceeded its output limit or sent an oversized or invalid reply
      | "grader_error" // the grader failed in the test; detail says how and where
      | "error"; // the test couldn't run, e.g. a host process was lost
    score: number; // clamped to [0, maxScore], to a micropoint; 0 unless the grader ended the test normally
    maxScore: number;
    required?: true | number; // must pass, or reach this score, for its grader to pass
    feedback?: string; // from the grader
    detail?: string; // from the host, e.g. why the test timed out or crashed, or the grader's error
    stdout?: string;
    stderr?: string;
    calls: number;
    studentVmMs: number; // measured student VM request time
    gradingWallMs: number; // elapsed from opening the test until it ends
    durationMs: number;
  }[];
  score: number;
  maxScore: number; // the selected graders' points, when compiled ahead
  graders: { name: string; score: number; maxScore: number; verdict: Verdict }[];
  verdict: Verdict; // the graders' together
  studentVmMs: number; // sum across tests
  gradingWallMs: number; // elapsed grading phase, including grader setup and teardown
  durationMs: number; // full job elapsed time, including compilation
}
```

where

```ts
type Verdict =
  | { kind: "passed" } // every criterion is met
  | { kind: "failed"; reasons: string[] } // a required test wasn't cleared, or the minimum score not reached
  | { kind: "error"; reasons: string[] } // no verdict: something went wrong that wasn't the submission's doing
  | { kind: "none" }; // no criteria
```

**Verdicts gate on required tests and minimum scores.** A grader's criteria are its required tests and its manifest `minScore`. Its verdict is `passed` if each required test passed (`required: true`) or reached its required score, and its tests together reached the minimum score, and `failed` with the reasons otherwise; a submission that doesn't compile fails every criterion. A grader with neither is `none`. A minimum is points, or a percentage of the grader's maximum, compared exactly as `score * 100` against `percent * maxScore`, since a percentage may have at most 6 decimal places too. Comparisons are exact (see `endTest` above): a positive minimum is at least a micropoint, which zero points never reach. A points minimum above the grader's maximum, or a percentage of a grader whose tests score no points, is refused once the grader is compiled, as a grader that doesn't compile. Any error gives no verdict: a test of the grader with status `grader_error`, `grader_timeout` or `error`, a planned test without a result, or a grader whose tests are unknown (not compiled) makes it `error`, whatever its criteria and its other tests, since the error might hide what the submission did. The job's verdict is `error` if any grader's is or the job had an `infrastructure_error`, `input_error` or `grader_error`, else `failed` if any grader's is, else `passed` if any grader's is, else `none`. What a failed verdict means for the grade is the course's policy: scores aren't changed, and the per-grader scores and verdicts let the report be post-processed for other policies.

**The result is for teachers only.** It contains the names of hidden tests (which may include their inputs), grader feedback and log, and the student's output. A student-facing view of the result, e.g. for an LTI integration, is out of scope for now.

## Repository layout

npm workspaces, TypeScript 6, ESLint (flat config, typescript-eslint `strictTypeChecked`), Prettier, Node ≥ 26.

| Package                               | Environment | Contents                                                                                                                          |
| ------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol`                   | agnostic    | zod schemas: assignment manifest, grader protocol, results                                                                        |
| `packages/core`                       | agnostic    | VM and adapter interfaces, job runner (test-case state machine, deadlines), local provider, RPC and remote providers              |
| `packages/runtime-popcorn`            | agnostic    | Adapter, plus `elixir/` (Mix project: student stub and `Sandbox` grader library) and the cooked runtime bundle (`bundle/`, built) |
| `packages/node`                       | Node        | `worker_threads` Web Worker shim, sandbox host processes and their pool, assignment loading                                       |
| `packages/cli`                        | Node        | Batch grading: `dp-grade examples/fib examples/fib/submissions -o results.json`                                                   |
| `packages/runtime-swipl`              | later       | Adapter, plus the Prolog stub and grader library                                                                                  |
| `packages/server`, `packages/browser` | later       | REST API and in-browser host                                                                                                      |

- **Providers compose.** A `VmProvider` hands out VMs. `LocalVmProvider` boots them in the current realm from adapters; `serveVmProvider` and `RemoteVmProvider` connect one across any message channel (pipes to a host process now; a `MessagePort` to a worker in the browser later); `ProcessPool` gives each job (`forJob()`) host processes of its own, each serving a `LocalVmProvider`. A provider's VMs load artifacts compiled by its own VMs; a remote provider keeps them on the serving side.
- **Remote replies are validated** with zod on the trusted side, because host processes belong to the untrusted zone.

- **Development runs straight from source.** Packages export a `source` condition that points at `src/*.ts`, and Node runs it with type stripping (`node --conditions=source`).
- **Builds go through `tsc -b`.** `tsc -b` emits `dist/` for publishing and for the browser bundle.
- **Code stays erasable** (`erasableSyntaxOnly`) so Node can run it directly.
- **Tests use `node:test`.**
- **TypeScript 7** (the native compiler) can replace `tsc` for builds once typescript-eslint supports it.

## Student-side contract

Each runtime's student-side stub implements sessions, handles and shapes. Calls follow the language's evaluation model. The runtime encodes these operations in opaque call payloads.

| Concept     | Meaning                                                                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Session** | Created when the submission is loaded into a test's VM. All calls of the test run in the same execution context (in Elixir, one process), so state kept between calls is never copied.                                                                             |
| **Handle**  | An index into the session's table of kept values. Handles may appear anywhere in later call arguments, where the stub substitutes the kept values. They are valid only within their test. Forged handles are harmless: they only index the student VM's own table. |
| **Shape**   | Says which parts of a result are transferred to the grader and which stay in the VM. It is applied inside the student VM, so kept parts are never serialized.                                                                                                      |
| **Fetch**   | `fetch(handle, shape)` transfers (part of) a kept value later, without running student code.                                                                                                                                                                       |

The shape determines the transfer of a value. Elixir also has a shape for lazy enumerables.

| Shape      | Applies to                    | Elixir syntax                             | Prolog syntax                                     |
| ---------- | ----------------------------- | ----------------------------------------- | ------------------------------------------------- |
| value      | anything: transferred as data | `:value`                                  | `value`                                           |
| handle     | anything: kept in the session | `:handle`                                 | `handle`                                          |
| ignore     | anything: dropped             | `:ignore`                                 | `ignore`                                          |
| positional | tuples, compound terms        | `{:value, :handle}`                       | `f(value, handle)` (functor and arity must match) |
| keyed      | maps, structs, objects        | `%{count: :value}` (only the listed keys) | —                                                 |
| elements   | each element of a list        | `[:handle]`                               | `[handle]`                                        |
| stream     | each item of an enumerable    | `{:stream, :value}`                       | —                                                 |

A result that doesn't fit its shape (say, a 3-tuple for `{:value, :handle}`) is reported as `shape_mismatch`, with a preview of the value.

**Transferring values.** `value` parts are encoded so that the grader can always decode them safely:

- Names the grader may not know (Elixir atoms, Prolog atoms in a VM with atom limits) are sent as text. The grader library turns them back into names only if they already exist on its side; otherwise they arrive as an "unknown name" value (`%Sandbox.UnknownAtom{}`). That is enough, because a grader can only expect names it mentions itself.
- Values that only mean something inside the student VM, such as processes, references, ports and closures, automatically become handles.
- Structs carry behaviour in the grader VM (their protocol implementations), so the grader restores only data structures: in Elixir, `MapSet`, `Range`, `Date`, `Time`, `NaiveDateTime` and `DateTime` (with the ISO calendar), plus the structs defined in the assignment's included files, and only with exactly their keys. Other structs of modules the grader knows fail the call with `{:unsupported_struct, name}`; maps whose struct name the grader doesn't know arrive as plain maps.
- In Prolog, unbound variables arrive as fresh variables, with sharing preserved as in `copy_term/2`. A `handle` keeps the original term in the session, including attributes such as CLP(FD) constraints.

## Grader libraries

### Elixir (`Sandbox`)

```elixir
import ExUnit.Assertions
require Sandbox

# The top level runs once, when the grader is compiled; test bodies run for
# each submission, with the values of the variables they use captured.
for n <- [0, 1, 20] do
  expected = FibReference.fib(n) # a compile-only reference solution

  Sandbox.test "fib(#{n})" do
    t -> assert ^expected = Sandbox.call!(t, Solution.fib(n))
  end
end

# Options include max_score, required (must pass, or reach a score, for the grader to
# pass), timeout (student VM time), and grader_timeout (wall time).
Sandbox.test "stack keeps its state", max_score: 2, timeout: "500ms" do
  t ->
    # call! fails the test unless the call succeeds.
    s = Sandbox.call!(t, Solution.new_stack(), return: :handle)
    s = Sandbox.call!(t, Solution.push(s, 1), return: :handle)
    s = Sandbox.call!(t, Solution.push(s, 2), return: :handle)
    # Keep the second element of the result in the student VM.
    assert {2, _s} = Sandbox.call!(t, Solution.pop(s), return: {:value, :handle})
end

Sandbox.test "naturals is a lazy stream" do
  t ->
    naturals = Sandbox.call!(t, Solution.naturals(), return: {:stream, :value})
    assert Enum.take(naturals, 3) == [0, 1, 2]
end
```

- **A grader script is a module body:** its top level runs once, when the grader is compiled, without a submission. It can compute anything (test inputs, expected answers from compile-only modules), define helper functions, and must not call the student VM. Each `Sandbox.test` registers a test; its body runs for each submission, with the variables it uses from around it captured at registration. `Sandbox.test` also works in macros and functions that the top level calls, e.g. from a compile-only file: the body of a test in a function is compiled into the grader script when the function runs, as if the function were a macro, so it can't call the function's own module: a local call in it is a compile error, rather than a call to a function of the grader script's that happens to have the same name. Captured values and options must be plain data (no pids, references, ports or funs). Compile-only modules are not part of the compiled grader, so a public grader shipped to browsers contains the expected answers its tests need but not the reference solution; a run-time call into them is a compile error (calls through `apply/3` with a computed module can't be detected).
- **`Sandbox.test`** binds the test handle in the arrow clause, and registers tests only while the script's top level runs (in loops and other expressions there, or in macros and functions called there). It accepts duration strings such as `timeout: "500ms"` and `grader_timeout: "10s"`. Integer milliseconds are accepted too, including results of OTP helpers such as `:timer.seconds(2)`. [OTP timer conversions](https://www.erlang.org/doc/apps/stdlib/timer.html#seconds/1)
- **`Sandbox.call(test, Solution.fun(args), opts)`** makes the call in the test's student VM (a macro; `Sandbox.call(test, mod, fun, args, opts)` takes a computed function) and returns `{:ok, value}` or `{:error, reason}`. Arguments are data and handles of the same test; funs are rejected, because the submission could read their code and captured variables.
  - `return:` specifies the result shape and defaults to `:value`.
  - The reason is `{:raise, "ArgumentError", message}`, `{:throw, text}`, `{:exit, text}`, `{:shape_mismatch, preview}`, `{:invalid_handle, id}`, `:session_lost` (the session process died), `:timeout`, `:crashed`, `:output_limit` or `:protocol_error`.
- **`Sandbox.fetch(test, handle, shape)`** transfers a kept value using the requested shape.
- **`Sandbox.call!` and `Sandbox.fetch!`** take the same arguments, and return the value of a successful result. Otherwise they raise `ExUnit.AssertionError`, so the test fails like a failed assertion, with feedback that describes the call and what it did instead (e.g. `Solution.fib(-1) raised ArgumentError: negative`). Asserting on their value keeps a failed call and a wrong answer apart: `assert ^expected = Sandbox.call!(t, Solution.fib(n))`.
- **`{:stream, element_shape}`** works anywhere in a return or fetch shape. The grader gets a standard lazy enumerable it can use with `Enum` and `Stream` inside the test. Each traversal starts a fresh reduction of the original enumerable in the student VM, applies the element shape there, and transfers one item per IPC request as needed. Halting the grader's traversal closes the corresponding student traversal. Enumeration errors raise `Sandbox.StreamError` with the call error as its `reason`.
- **Scoring is explicit:** a test only scores what its body awards. A body that ends with an assertion (`assert`, `refute`, `assert_raise`, …) gets the full score if it completes. Otherwise it returns `:pass` (full score), `{:score, n}` or `{:score, n, feedback}` (partial credit), or `:fail` or `{:fail, feedback}`; a failed assertion, or a student stream that fails (`Sandbox.StreamError`), scores zero with its message as feedback.
- **Everything else is a grader error:** any other exception, throw or exit, and any other return value (`true` and `false` included, e.g. a comparison, or a student call's result returned by mistake). The test scores zero with status `grader_error`, and its detail has the exception and where in the grader it happened (frames of the script and its included files). So a grader checks what the student VM returns with assertions: `Sandbox.call!` fails the test unless the call succeeds, and `assert` checks its value and can bind as well (`assert {2, s} = Sandbox.call!(t, Solution.pop(s), return: {:value, :handle})`); a bare match would raise `MatchError` when a submission returns something else, which then reads as a mistake in the grader. A grader error is never the submission's fault alone, so `dp-grade` flags it for review, as it does a `grader_timeout` and a test that couldn't run (`error`). Feedback must be a string: a result with other feedback is a grader error too.
- **Doesn't compile:** a body that ends with a bare `Sandbox.call`, `Sandbox.fetch`, `Sandbox.call!` or `Sandbox.fetch!` doesn't compile, since it would award the score whatever the student VM returned. The last expression is resolved as the compiler would, so an alias, an import, a pipe or a helper macro that expands to such a call is caught, and one that expands to an assertion counts as an assertion. Only direct calls are seen: `r = Sandbox.call!(…); r` compiles, and returns the student's value, which is a grader error unless it happens to be a result. This guards against a grader author's mistakes; graders are trusted.
- **Checking the contract:** only through calls. Award marks for behaviour the grader observes, never for what the student VM claims about the submission. A missing function fails each call that needs it with a `{:raise, "UndefinedFunctionError", message}` reason.

### Prolog (`library(grader)`, planned)

SWI-Prolog already has a `library(sandbox)`. The planned `student_call(Test, Goal)` runs the annotated goal in the student VM. It succeeds for each solution, asks the student VM to resume the goal on backtracking, and fails when the solutions are exhausted.

Put each output annotation directly where the variable occurs in the goal, as `Var@Shape`. Every variable that is unbound at call entry needs an annotation. Repeated occurrences refer to the same student variable and use a consistent shape. The library strips the annotations before running the goal and unifies the shaped bindings with the grader's variables for each answer. Bound inputs and existing handles can appear directly in the goal. Use `_@ignore` to discard an output. Declare `@` as `op(200, xfx, @)` so the annotations bind tightly inside compound arguments. For example, `R@value-S1@handle` represents one `-/2` term with two annotated arguments. [SWI-Prolog operator declarations](https://www.swi-prolog.org/pldoc/man?predicate=op/3)

```prolog
:- use_module(library(grader)).
:- op(200, xfx, @).

:- test_case("fib(10)", [], T),
   (  student_call(T, fib(10, X@value)), X == 55
   -> test_pass(T)
   ;  test_fail(T, "expected fib(10, 55)")
   ).

:- test_case("solver keeps its state", [max_score(2), timeout("500ms"), grader_timeout("2s")], T),
   (  student_call(T, new_solver(p1, S0@handle)),
      student_call(T, step(S0, R@value-S1@handle)),
      student_call(T, solutions(S1, N@value)),
      R == progress, N == 3
   -> test_pass(T)
   ;  test_score(T, 1, "wrong state or count")
   ).

:- test_case("all paths", [], T),
   findall(P, student_call(T, path(a, z, P@value)), Ps),
   (  msort(Ps, [[a, b, z], [a, c, z]]) -> test_pass(T) ; test_fail(T, "wrong paths") ).
```

The planned `timeout/1` and `grader_timeout/1` options accept duration strings for the student VM budget and the grader wall-clock budget, respectively.

Use normal Prolog control constructs to consume answers, such as `once/1` for the first answer and `findall/3` to collect them. A student-side engine can retain the goal's choice points between IPC requests. In the grader, `setup_call_cleanup/3` can release the engine when the query is exhausted, cut, or unwound by an exception. Student exceptions and sandbox failures surface as grader exceptions. [SWI-Prolog engines](https://www.swi-prolog.org/pldoc/man?section=engine-predicates), [cleanup semantics](https://www.swi-prolog.org/pldoc/man?predicate=setup_call_cleanup/3)

## Proof-of-concept findings

The proof of concept ran Elixir submissions on Popcorn 1.0.2 (Elixir 1.20.4, OTP 29) under Node 26 on Linux, first in a single VM and then with a separate grader VM.

### Popcorn

- **Popcorn 1.0 is real Erlang/OTP 29 and Elixir 1.20.4**, compiled to Wasm with Emscripten using pthreads and `PROXY_TO_PTHREAD`. The 0.x releases used AtomVM.
  - The runtime is 2.4 MB of Wasm (825 KB brotli-compressed) and ships prebuilt in the `@swmansion/popcorn` npm package.
  - `mix popcorn.cook` packages the application and the OTP/Elixir apps it uses into tarballs, which are mounted into Emscripten's in-memory filesystem. It takes about 15 s.
- **Popcorn's OTP patches remove** OS processes, native sockets, dynamic NIF loading and crash dumps.
- **Keep tree-shaking off** (the default), or the compiler and evaluator get removed. Add ExUnit with `extra_apps: [:ex_unit]` if graders need it.
- **The VM reports a TTY**, so set `config :elixir, :ansi_enabled, false` to keep diagnostics free of ANSI escape codes.
- **The JS package targets browsers only** (`-sENVIRONMENT=worker`). Under Node it works with a shim of about 120 lines on top of `worker_threads`, which provides:
  - `globalThis.Worker` and, inside workers, `WorkerGlobalScope`, `self`, `name`, `location`, `onmessage` and `postMessage`;
  - message queuing until the worker module has finished evaluating, because browsers only deliver messages after that point;
  - `fetch()` for `file:` URLs;
  - a compiled module per `.wasm` file, shared by every worker in the process (`WebAssembly.instantiateStreaming` of a `fetch()` response).

  Node's `MessageEvent` loads undici on first use, which costs a worker thread about as much CPU as starting it, so the shim delivers its own message events.

  Emscripten recognizes a pthread worker by `globalThis.name == "em-pthread"`, so the shim must pass the worker's `name` through.

- **`Popcorn.init()` refuses to start when eval is unavailable.** Use `new Popcorn(opts)` followed by `boot()`, which skips that check.
- **`Popcorn.JS.bytes/1` isn't released in 1.0.2,** so payloads crossed the bridge as base64-encoded ETF.
- **Grader → host requests:** the grader sends `Popcorn.JS.send(%{..., reply_to: self()})`, which reaches the host's `onEvent` with a `Pid` object. The host replies with `vm.trySend(pid, object)`, and Elixir receives a map with string keys.

### Measurements (24-core machine)

| Metric                  | Result                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| VM boot                 | 0.26–0.35 s; 8 VMs in parallel in 1.0 s                                                                                    |
| Memory                  | about 340 MB RSS for the first VM in a process and about 250 MB for each additional VM, roughly independent of `maxMemory` |
| VM recycling            | 5 VMs booted and discarded in turn in one process: RSS stays at about 260 MB, no leak                                      |
| Busy VM                 | about 1 core (one BEAM scheduler)                                                                                          |
| Kill                    | `deinit()` (`Worker.terminate()`) stops a busy VM immediately and releases its 9 threads                                   |
| Output and event floods | host memory stays flat; the bridge tops out around 30 MB/s                                                                 |
| Trivial job             | about 0.55 s end to end with two VMs (grader and student)                                                                  |

### Attacks tried

| Attempt                                                               | Result                                                                                                     |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `:wasm.run_js` / `Popcorn.JS.run`                                     | **Host-side JS eval; RCE under Node** unless overridden (see the security model)                           |
| `File.read("/etc/passwd")`                                            | `{:error, :enoent}`: only the in-memory filesystem is visible                                              |
| `:os.cmd`, `System.cmd`, `Port.open({:spawn, …})`, `:erlang.load_nif` | refused                                                                                                    |
| `:gen_tcp.connect` to an IP address, `:socket.open`                   | `eprotonosupport`, invalid protocol                                                                        |
| Emscripten `WebSocket` socket emulation                               | not reachable from Erlang; Node without `--permission` would open the connection, `--permission` blocks it |
| Infinite loops, busy spawned processes                                | stopped by timeouts and `deinit()`                                                                         |
| Unbounded allocation                                                  | allocation failure at the `maxMemory` cap; the VM exits                                                    |
| `System.halt/1`                                                       | the VM exits and is reported as crashed                                                                    |
| Returning a pid, `&System.halt/0` or a new atom to the grader         | rejected by safe decoding                                                                                  |
| Redefining the student-side stub to fake results                      | no gain beyond what a lookup table could do; skipping the time limit is caught by host-side timing         |

- **Node's permission model also applies to worker threads.** Filesystem and `child_process` restrictions and `--disallow-code-generation-from-strings` were all verified inside workers.
- **Popcorn's VM needs `--allow-worker`,** because it runs in worker threads.

### Pitfalls

- **`binary_to_term(bin, [:safe])` only accepts atoms that already exist in the decoding VM.**
  - Student code is free to create atoms, so the student-side contract sends every atom as text and the grader restores only known ones (unknown ones become `Sandbox.UnknownAtom`).
- **A pid from the student VM decodes as a local pid in the grader VM**, and a fun would call grader-side code. Such values stay in the student VM as handles instead.
- **Funs from the grader must not be passed to the student.** An `erl_eval` closure would even work there (its code travels as data, and `:erl_eval` exists in both VMs), but the submission could read its code and captured variables, e.g. an expected answer. `Sandbox.call` rejects fun arguments.
- **After any failed or timed-out call, discard the VM straight away.**
  - Otherwise the next request can reach a dying process.
  - Track pending requests per VM, so a dying predecessor can't fail requests that belong to its replacement.

## Open items

- A JSON codec and value model for JS/TS graders, mapping each runtime's terms (atoms, tuples, compound terms).
- swipl-wasm: memory capping at instantiation, filesystem setup, and how grader-side Prolog talks to the host.
- Popcorn: reducing the roughly 250 MB of per-VM overhead (fewer pthreads).
- Host processes occasionally exited during a confined batch run in the container (once in about ten runs, without an OOM kill); not reproduced with `--debug` yet. Their jobs are now graded again (see `retried`), but the cause is unknown.
- Telling an OOM kill of a job's sandbox host process (the submission's doing, now that the process is its own) apart from other host loss, to report it as exceeding the memory limit instead of retrying.
- REST service: persistence, priorities (pre-submission vs. final), authentication, LTI. The server needs the network, but its host processes must not get it: run them in a network namespace without interfaces, e.g. in a separate grading container with `--network none` that the server talks to over a socket or a queue, with Node's network permission as the second layer.
