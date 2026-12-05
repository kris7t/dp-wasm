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

## 2. Data-only decoding of student replies [1]

`Sandbox.Term.decode` currently calls `Map.new/2` on the untrusted term. For a
map with a `__struct__` key, that dispatches to the struct module's
`Enumerable` implementation before the fields are checked. `[:safe]` still
admits local funs of modules the grader also has loaded, so a forged
`%Stream{}` could run code in the grader VM. Compressed ETF also makes the
wire-size limit a poor bound on decoded size.

- **Before `binary_to_term`:** reject compressed ETF (`<<131, 80, …>>`) and
  binaries over `payloadBytes`. Uncompressed ETF decodes to memory roughly
  linear in its size.
- **Validation pass:** walk the term with primitive operations only
  (`:maps.to_list`, `tuple_to_list`; no `Map.new` or `Enum`). Genuine replies
  wrap every atom, so reject:
  - raw atoms anywhere except as the tag of a `:"$a"`, `:"$h"` or `:"$s"`
    marker;
  - pids, references, ports and funs;
  - malformed markers.

  Build nothing during this pass.

- **Build pass:** restore atoms, then maps with `:maps.from_list`. Create
  handles and remote streams only after the whole term has validated. Today
  `remote_stream` can register a stream before a later part of the term throws
  `:forged`.
- **Struct policy:** a restored map with a `__struct__` key becomes a struct
  only if the module is loaded in the grader VM, exports `__struct__/0`, and
  the key set matches its definition exactly. A student-only module arrives as
  an `UnknownAtom`, so its map stays a plain map with no protocol dispatch. A
  known module with the wrong keys is a protocol error.
- **Remaining risk:** data-only structs with hostile field values (e.g. a huge
  `Range`) can still make the grader do expensive work. That is bounded by the
  grader VM's memory and deadline. Check that such a grader failure scores
  against that submission, not as an infrastructure error.
- **Tests:** forged replies (compressed, raw `__struct__` key, fun inside a
  struct, stream marker followed by forged data) and well-formed
  `MapSet`/`Date` replies. Use a mix test or the integration suite with
  `examples/fib/submissions/forge.exs`.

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
