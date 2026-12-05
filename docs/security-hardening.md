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

## 3. Enforce size limits before the coordinator allocates [2]

The coordinator, which serves every job in the batch, currently allocates whole
submissions, artifacts, replies and diagnostics before checking their sizes.
Worker cgroups do not cover those allocations.

- **CLI intake:** `stat`, then read at most the submission limit plus 1 byte.
  Reject larger files without reading them.
- **IPC transport:** replace Node's built-in IPC (`process.send`, advanced
  serialization) with length-prefixed frames on a dedicated pipe (fd 3).
  - The coordinator reads the 4-byte length first. Above the maximum frame
    size (derived from the limits: payload, output and diagnostics, plus
    overhead), it kills the host without buffering the frame.
  - Frames are JSON with base64 for `Bytes`, not `v8.deserialize`, which has
    amplification cases such as sparse arrays with huge lengths that zod would
    then iterate.
  - The `Channel` interface stays the same, so `RpcPeer` and browser mode are
    untouched.
- **Host side, for robustness only:** the adapter checks base64 lengths
  against `payloadBytes` before decoding; `server.ex` caps the number and
  length of diagnostics. The coordinator's frame limit remains the security
  boundary, because a compromised host may ignore these.
- **Tests:** unit tests of the frame reader (oversized header, split frames,
  garbage); an integration test with huge diagnostics or output.

## 4. Host loss and VM acquisition [4]

Two submissions can share a host process. When it dies, the coordinator maps
its VMs to `crashed`, so another submission can get a compile error or a
zero-scored test. Initial leases are also awaited outside the job deadline.

- **Distinct outcome:** add `VmExit.reason: "host_lost"`, separate from
  `crashed`. Set it in `remote.ts` when the peer closes, and when a host is
  killed for an oversized frame (step 3).
- **Abort and retry:** in `runJob`, a `host_lost` on a student or grader VM in
  any phase aborts the job with a retryable failure. It is never mapped to a
  compile error or a test score.
- **Isolated retry:** the batch runner retries the job once on an exclusive
  host process (a new `ProcessPool` lease option that reserves a whole host).
  If the isolated run also loses its host, the result is
  `infrastructure_error`, with a detail naming the submission, for manual
  review. This attributes deliberate host kills correctly and also covers the
  unexplained intermittent host exit (see ARCHITECTURE.md open items).
- **Cancellable leases:**
  - `lease(runtime, options, signal)` takes an `AbortSignal`.
  - `job.ts` bounds every lease by a lease timeout and the job deadline.
  - `RemoteVmProvider` releases a VM that arrives after its lease was aborted.
  - `LocalVmProvider` disposes the abandoned boot.
  - A lease timeout counts as host loss: retryable, and the host is recycled.
- **Tests:** in core with the fake runtime: the host dies mid-compile, mid-test
  and during grading; a lease stalls; a job sharing the dead host is retried
  and scores normally.

## 5. Deployment guidance (docs only) [3]

- **README Docker example:** add `--network none`, `--memory`,
  `--pids-limit` and `--cpus` to the primary example. State that real
  submissions need `--confine cgroup --sandbox-user required` (the image's
  defaults); `auto` is for development.
- **ARCHITECTURE security model:**
  - Node's permission model is defence in depth, not a boundary.
  - Network isolation of host processes relies on the container's network
    namespace, because Node 24 has no network permission.
  - A future REST server needs network, so its host processes must run in a
    separate network namespace. Add this to the open items.
  - Node's network permission (Node 25+) is a possible later upgrade.
