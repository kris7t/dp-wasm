# Security hardening plan

Follow-up to a security review of the grading pipeline. Steps are listed in the
order they should be done; each is one commit. The review's finding numbers are
given in brackets.

## 1. Rely only on student calls; mark the JSON as teacher-only [5] — done

- The public grader's export check used compile metadata that the student VM
  produced, so a student could forge it. Removed the check,
  `Sandbox.exported?/3`, `Sandbox.compile_info/0`, and the `info` payload
  through the compile and grade pipeline. A missing function fails each call
  that needs it with `{:raise, "UndefinedFunctionError", message}`.
- Documented that the full JSON result is for teachers only: it contains hidden
  test names (which may include inputs), feedback, grader logs and student
  output. A student-facing result (e.g. for LTI) is out of scope for now.

## 2. Data-only decoding of student replies [1] — done

`Sandbox.Term.decode` called `Map.new/2` on the untrusted term. For a map with
a `__struct__` key, that dispatches to the struct module's `Enumerable`
implementation before the fields are checked. `[:safe]` still admits local
funs of modules the grader also has loaded, so a forged `%Stream{}` could run
code in the grader VM. Compressed ETF also made the wire-size limit (enforced
by the coordinator on every reply) a poor bound on decoded size.

- **Before `binary_to_term`:** compressed ETF (`<<131, 80, …>>`) is rejected.
  Uncompressed ETF decodes to memory roughly linear in its size.
- **Validation pass:** the `{:ok | :error, value}` envelope is checked, then
  the value is walked with primitive operations only (`:maps.to_list`,
  `element/2`). Genuine replies wrap every atom, so it rejects raw atoms
  outside the `:"$a"`, `:"$h"` and `:"$s"` markers, pids, references, ports,
  funs and malformed markers. Nothing is built during this pass.
- **Build pass:** restores atoms, handles and streams, and maps with
  `:maps.from_list`, only after the whole value has validated. (Remote streams
  turned out to be lazy, so they never registered anything early.)
- **Struct policy:** a restored map whose `__struct__` is a known module
  becomes a struct only for an allowlist, and only with exactly the struct's
  keys: `MapSet`, `Range`, `Date`, `Time`, `NaiveDateTime`, `DateTime` (the
  calendar ones only with `Calendar.ISO`, since their functions call the
  calendar module named in the field), plus the structs of the assignment's
  included files. An allowlist rather than "any loaded struct", because some
  standard structs hold data that native code trusts (e.g. a `%Regex{}`'s
  compiled pattern). Other known structs, including the grader library's own
  (`Sandbox.Handle`, `Sandbox.UnknownAtom`), fail the call with
  `{:unsupported_struct, name}`; maps whose struct module the grader doesn't
  know stay plain maps.
- **Found along the way:**
  - `Sandbox.UnknownAtom`'s `Inspect` implementation called `String.to_atom/1`
    on the student-supplied name, so inspecting replies could fill the grader
    VM's atom table. It now formats the name without creating the atom.
  - The student side couldn't transfer structs at all: `Transfer.value/2` and
    `resolve/2` enumerated a `MapSet` as a collection. Both now traverse maps
    with `:maps.to_list`.
- **Remaining risk:** allowed structs with hostile field values (e.g. a huge
  `Range`) can still make the grader do expensive work. That is bounded by the
  grader's per-test deadline (`grader_timeout`, scoring zero) and the grader
  VM's memory limit (a crash makes the job a `grader_error` for review), and
  stays within that submission's job.
- **Tests:** integration tests for forged replies (compressed, raw
  `__struct__` key, fun inside a struct, stream marker followed by a raw
  atom, a forged `Sandbox.Handle` struct) and for transferring allowed,
  unsupported and unknown structs.

## 3. Enforce size limits before the coordinator allocates [2] — done

The coordinator, which serves every job in the batch, allocated whole
submissions, artifacts, replies and diagnostics before checking their sizes.
Worker cgroups do not cover those allocations.

- **CLI intake:** reads at most the submission limit plus 1 byte; `runJob`
  rejects anything longer ("exceeds the limit of N bytes").
- **Transport:** Node's built-in IPC buffers and deserializes each message
  in its internals, with no size limit, so it can't be hardened from outside.
  It is replaced by length-prefixed JSON frames (`packages/node/src/frames.ts`,
  bytes as base64): the coordinator writes to the host's stdin and reads from
  fd 3. A frame whose header announces more than `maxMessageBytes` (derived
  from the limits by `maxMessageBytes()` in core) closes the channel unread,
  and the pool kills the host and logs why. Invalid JSON does the same.
  - Not stdout, where stray runtime logging would corrupt the stream; not a
    `node:net` socket, which host processes may not open under the permission
    model of Node 25+. Extra stdio pipes should work on Windows too, but only
    Linux is tested.
  - The `Channel` interface is unchanged; it now promises JSON values with
    `Uint8Array`s, where `undefined` properties may go missing.
- **Host side:** `VmOptions.payloadBytes` lets the adapter check base64
  lengths before decoding: an oversized artifact is a compile error, an
  oversized reply a `protocol_error` with that detail. The adapter caps
  diagnostics (count and length), and the grader bridge refuses oversized call
  payloads and truncates feedback, so an honest host's messages always fit.
- **Tests:** unit tests of the frame reader and stream channel (split and
  joined frames, oversized header, invalid JSON); integration tests for capped
  diagnostics, oversized artifacts and replies, and a host process killed for
  an oversized message.

## 4. Host loss and VM acquisition [4] — done

Two submissions could share a host process. When it died, the coordinator
mapped its VMs to `crashed`, so another submission could get a compile error
or a zero-scored test; a host killed for an oversized message (step 3) showed
up as a compile error the same way. Leases were also awaited outside the job
deadline.

- **Distinct outcome:** `VmExit.reason` and `VmFailure.kind` have
  `host_lost`. `RemoteVmProvider` reports it for its VMs when the channel
  closes, and its leases reject with `HostLostError`. The pool records why it
  killed a host (`lose(reason)`): an oversized or invalid message, or no
  heartbeat answer; VMs report that as the detail.
- **Abort and retry:** `runJob` abandons an attempt on `host_lost` in any
  phase (compilation, the grader VM, a test's student VM: lease, load, call or
  exit) and grades the job again from scratch with a fresh deadline. It is
  never mapped to a compile error or a test score.
- **Isolated retry:** the retry uses `VmProvider.isolated()`, which
  `ProcessPool` implements with host processes of its own for that job (one
  per role, one slot, no warm VMs). `JobResult.retried` records why the job
  was graded again, and the CLI's summary line shows it. Losing a host again
  makes the job an `infrastructure_error` ("lost twice, the second time while
  grading only this submission"). This also covers the unexplained
  intermittent host exit, whose cause is still open.
- **Cancellable leases:** `lease(runtime, options, signal)` takes an
  `AbortSignal`, and `runJob` bounds every lease by the job deadline; running
  out of job time while leasing is a job timeout during grading, and an
  `infrastructure_error` before compilation. `RemoteVmProvider` disposes
  a VM that arrives after its lease was aborted, `LocalVmProvider` disposes the
  abandoned boot, and the pool stops waiting for a free slot.
- **Lease timeout, in the pool:** only the pool can tell waiting for capacity
  from a slow host, so it applies the lease timeout (`leaseTimeoutMs`, 60 s)
  only once it has picked a host: to the host starting and handing out a VM.
  A host that doesn't is reported as lost (`HostLostError`) and retired; the
  heartbeat can't catch it, because the main thread stays responsive while a
  boot hangs in worker threads. A full pool is bounded by the job deadline
  only, and is never mistaken for a lost host.
- **Leaked slots:** a slot used to be freed only when its VM reported its
  exit, so a VM whose teardown hung kept its slot forever. Now a disposed VM
  that hasn't reported its exit within 10 s frees its slot anyway, and its
  host process is retired (killed once its other VMs are done).
- **Tests:** core tests with a provider that loses or stalls chosen leases:
  host lost during compilation, for the grader VM and for a test's student
  VM, lost again in isolation, a lease reporting its host lost, and job time
  running out while leasing. An integration test checks that a pool whose
  hosts can't hand out a VM within the lease timeout retires them and reports
  them as lost. The slot reclaim for a hung teardown is untested. The integration test of a host killed for an oversized
  message now expects the isolated retry and then an `infrastructure_error`.

## 5. Node 26 and deployment guidance [3]

- **Bump to Node 26:** under `--permission`, Node 25+ also denies network
  access (`node:net` and friends) unless `--allow-net` is given, so host
  processes get a network sandbox on the Node side too. (Observed on Node
  26.13.1: opening a socket in a host process fails with `ERR_ACCESS_DENIED`,
  permission `Net`.) Update `engines`, the Dockerfile's build and runtime
  images (check that a distroless `nodejs26` image is published), CI, and the
  docs that say Node 24. Never pass `--allow-net` to host processes.
- **README Docker example:** keep the Docker-side sandboxing regardless: add
  `--network none`, `--memory`, `--pids-limit` and `--cpus` to the primary
  example. State that real submissions need `--confine cgroup
--sandbox-user required` (the image's defaults); `auto` is for development.
- **ARCHITECTURE security model:**
  - Node's permission model is defence in depth, not a boundary, including
    its network restriction.
  - Network isolation therefore still relies on the container's network
    namespace as well.
  - A future REST server needs network, so its host processes should still
    run in a separate network namespace, with Node's network permission as a
    second layer. Add this to the open items.
- **Fix the `ProcessPool` doc comment,** which claims host processes have no
  network; true only from Node 26 on.
