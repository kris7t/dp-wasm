# dp-wasm

Sandboxed grading of student programs in WebAssembly language runtimes
(Elixir via Popcorn now, SWI-Prolog next). See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design and the findings of the proof of concept it is based on.

## Setup

Requires Node.js 26 or later, and Elixir 1.20.4 on Erlang/OTP 29 to build the
Popcorn runtime bundle (the versions Popcorn 1.0.2 is built against).

```sh
npm install
npm run build:bundle   # cooks packages/runtime-popcorn/bundle (mix popcorn.cook)
```

## Grading

```sh
npm run grade -- examples/fib examples/fib/submissions -o results.json
npm run grade -- examples/fib examples/fib/submissions/good.exs -g hidden
```

`dp-grade <assignment-dir> <submission-file-or-dir>...` grades each
submission and writes the results as JSON (to stdout, or `-o <file>`), with a
one-line summary per submission on stderr. A submission is a file, or a file
with the submission's extension in a given directory; it is identified by its
path as given, so that one directory per student works, and a file given
twice is refused, as is an input that is neither a directory nor a regular
file. When grading a single submission, each test that didn't fully pass
gets a line with its score and why (the grader's feedback, e.g. a failed
assertion, or what went wrong). The exit code is 1 if a result
needs a look at the grading rather than the submission: an infrastructure
error, a submission that couldn't be read (its result says why, e.g. it
isn't a regular file; the others are still graded), or a test whose outcome
the submission didn't decide: the
grader failed (`grader_error`, e.g. an exception other than a failed
assertion, with where in the grader it happened), ran out of its own time
(`grader_timeout`), or the test couldn't run (`error`). Graders should check what the student VM returns with
assertions (`assert 55 = Sandbox.call!(…)`), not bare matches. With `--glob`, the arguments are glob patterns (quote
them, e.g. `'submissions/*/fib.ex'`) that dp-grade expands itself, so
there is no limit on the length of the command line. Options: `-j <n>` grades `n`
submissions in parallel (default 1; each gets sandbox processes of its own, which may use `--job-cpus` CPUs together, default 2, when confined in cgroups; keep `-j` × `--job-cpus` below the CPUs available so that submissions don't slow down each other's code), `-g <name>` selects the graders to run
(repeatable or comma-separated; default: all, in manifest order; only their
tests are scored), `--student-isolation <mode>` and `--grader-isolation <mode>`
override how the assignment keeps tests apart (`vm`, `reset` or `none`; see
[isolation](ARCHITECTURE.md#isolation)), and `--debug` shows the sandbox host
processes' stderr as it is.

Paths, diagnostics, feedback and errors on stderr show control and
bidirectional formatting characters as escapes such as `\x1b` or `\u202e`, so
that a submission can't rewrite or reorder what the terminal shows. The JSON
keeps the original strings, with these characters as `\u` escapes, so that it
is safe to print as well.

Ctrl+C (SIGINT) or SIGTERM, e.g. `docker stop`, stops grading: the sandbox
processes are stopped and their cgroups removed, the results of the
submissions graded so far are written, and the exit code is 130 or 143. The
submissions being graded, and the ones not started, are left out of the
results, and stderr says how many there are. A second signal stops at once,
without writing results.

The JSON is for teachers only: it contains hidden test names, grader
feedback and student output. It includes the student VM's `stdout` and
`stderr` under `compile` and on each test result that produced output. The
compilation and each test have a combined output limit of 64 KiB by default. If one exceeds the limit, the host stops its VM and keeps
the output collected up to that point. Each result records the `isolation`
it was graded with.

With `-o`, only the user running dp-grade can read the results file (mode
0600). It replaces an existing file or symbolic link at that path once
grading ends, instead of writing to where the link points. A destination that
exists but isn't a regular file is refused. To write anywhere else, such as
to a pipe, omit `-o` and redirect stdout; its permissions are then up to you.

Each result also has a verdict, for the job and for each grader, with the
grader's score: `passed`, `failed` (a test with the `required` option didn't
pass or reach its required score, or the grader's tests didn't reach its
`minScore` in the manifest, in points or as a percentage such as `"40%"`, for
each grader or in `allGraders` for all;
reasons say which), `error` (no verdict, since a test's outcome wasn't the
submission's doing, or the job failed), or `none` (no required tests and no
`minScore`). The summary line shows it, and for a single submission, why it
failed. A verdict doesn't change the scores: what a failed verdict means for
the grade is up to you. Scores are exact to a millionth of a point: declared
ones have at most 6 decimal places, and computed ones are rounded to one, so
floating-point rounding never decides a verdict. See
[the results](ARCHITECTURE.md#assignments-and-results).

The JSON also reports `studentVmMs` and `gradingWallMs` for each test and for
the job. Job-level `studentVmMs` sums student VM request time across tests,
and `gradingWallMs` covers the grading phase after compilation. The manifest's
`graderTimeout` defaults to `"15s"` per test. Elixir graders can pass an
override such as `grader_timeout: "30s"` to `Sandbox.test`. Graders are
compiled once, before grading starts, within `graderCompileTimeout` (default
`"1m"`); that includes whatever a grader script's top level computes, such
as expected answers from a compile-only reference solution.

Manifest timeouts accept duration strings such as `"500ms"` and `"2m"`, or
integer milliseconds. The submission cap (`submission.maxSize`), memory,
output (`limits.outputSize`), payload (`limits.payloadSize`), and compiled
grader (`limits.graderArtifactSize`, default `"16 MiB"`, room for expected
answers a grader embeds) accept
size strings such as `"100 kB"` and `"64 KiB"`, or integer bytes. Memory
(`limits.memory` and `limits.graderMemory`) must be one the runtime enforces
exactly: Popcorn takes 64 MiB to 2 GiB, in whole MiB, so `"100 MB"` is
refused when the assignment is loaded.

Sandbox host processes are confined in cgroups when a delegated cgroup v2
subtree is available (`--confine auto|cgroup|none`); on systemd hosts, run
`systemd-run --user --scope -p Delegate=yes npm run grade -- …` to get one.
When running on Linux as root, each runs as an unprivileged user of its own, with a
uid from 2000000000-2000999999 (`--sandbox-user`; `required` fails unless that
is possible; a range such as `1900000000-1900099999` picks other uids, and
`<uid>[:<gid>],<uid>[:<gid>]` fixed ones for students and graders). A uid
is never handed out while a process has it, but graders running side by side
on one host, outside containers, need disjoint ranges: both could pick the
same free uid at once. Host processes never run as root: a grader running as
root that can't give them users of their own refuses to start. Both settings can also come from
`DP_WASM_CONFINE` and `DP_WASM_SANDBOX_USER`, e.g. to make them mandatory in a
container image. The first line on stderr reports the confinement in effect.

On Linux, `DP_WASM_SANDBOX_HELPER` points to an absolute path to `dp-wasm-init`.
For each host process it keeps standard I/O and the coordinator channel,
sets `no_new_privs`, and uses seccomp to limit socket creation to Unix sockets.
With Landlock available, it also applies a filesystem policy that allows
reads of installed code, runtime assets and selected system paths. Keep
assignments, submissions and reports outside the allowed trees. Landlock ABI
1 (Linux 5.13) supplies read isolation, ABI 3 (Linux 6.2) adds truncation
protection, and ABI 6 (Linux 6.12) limits signals and abstract Unix socket
connections to the worker's Landlock domain. The running kernel must enable
Landlock and the container runtime must allow its syscalls.

`DP_WASM_LANDLOCK=auto` uses Landlock when available and reports the reason if
it is unavailable. `required` aborts when the policy cannot be applied, and
`none` disables Landlock. A configured helper still applies the other
protections in `none` mode and on fallback. Native development defaults to
`auto`. To use the helper in a Linux checkout, build it with the pinned Rust
toolchain:

```sh
(cd docker/init && cargo build --locked)
DP_WASM_SANDBOX_HELPER="$PWD/docker/init/target/debug/dp-wasm-init" \
  DP_WASM_LANDLOCK=required npm run grade -- examples/fib examples/fib/submissions/good.exs
```

For real submissions, require all three layers
(`--confine cgroup --sandbox-user required` and `DP_WASM_LANDLOCK=required`,
as the container image does) and add the outer limits described under
[Docker](#docker). Host processes are
denied network access by Node's permission model, but that is only a second
layer.

An assignment is a directory with an `assignment.json` and grader scripts; see
[examples/fib](examples/fib) and the "Grader libraries" section of the architecture.

## Docker

```sh
docker build -t dp-wasm .
docker run --rm --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  --network none --memory 8g --pids-limit 2048 --cpus 4 \
  -v "$PWD/examples/fib:/work/fib:ro" dp-wasm fib fib/submissions -j 3 --job-cpus 1
```

The image requires cgroup confinement, Landlock, and a distinct unprivileged
user per sandbox process. If Landlock is unavailable, add
`-e DP_WASM_LANDLOCK=auto` to allow a fallback. Before grading real
submissions in that mode, mount grader and submission files under a directory
that the coordinator can traverse and the sandbox users cannot. A read-only
mount still allows reads.
`--cap-add SYS_ADMIN` lets its entrypoint make the container's cgroup
namespace writable; before starting the grader, it drops that and every other
capability except `SETUID`, `SETGID` and `KILL`.
`--security-opt apparmor=unconfined` is needed where AppArmor denies the mount
(e.g. Ubuntu); the entrypoint switches back to the runtime's default profile
(`docker-default`, or Podman's `containers-default-*`) before starting the
grader. Without them, grading fails with an explanation.

The other options are the container-wide limits, which bound everything the
per-job cgroups don't (the coordinator included); size them for the
concurrency (`-j`), with `--cpus` above `-j` × `--job-cpus`. Nothing in the
image needs the network. The worker's seccomp filter blocks Internet socket
creation, and `--network none` isolates the whole container.

To grade without cgroups instead, set `-e DP_WASM_CONFINE=auto`; then the
container needs no extra privileges at all, and can even drop most of the
default ones:

```sh
docker run --rm --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --network none --memory 8g --pids-limit 2048 --cpus 4 \
  -e DP_WASM_CONFINE=auto -v "$PWD/examples/fib:/work/fib:ro" dp-wasm fib fib/submissions
```

(`SETUID`/`SETGID` let the grader run sandbox processes as unprivileged users; `KILL`
lets it stop a hung one.) Without per-process cgroups, a submission that
exhausts memory can only be stopped at the container's limit, where the
kernel prefers to kill sandbox host processes because the helper sets their
OOM score before Node starts. See "Container image" in the
architecture for the details.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) lints and tests
everything, builds the image, smoke-tests it (confined grading of the example
assignment, and refusal without the options above), and publishes it to GHCR as
`ghcr.io/<owner>/<repository>` for pushes to `main` and `v*` tags.

## Development

```sh
npm run check              # format:check + lint + build + unit tests
npm run test:integration   # grades examples/fib with real VMs (needs the bundle)
DP_WASM_IMAGE=dp-wasm npm run test:image   # smoke-tests a built container image
npm run build              # tsc -b → packages/*/dist
npm run lint               # ESLint (typescript-eslint strictTypeChecked)
npm run format             # Prettier
(cd packages/runtime-popcorn/elixir && mix format)
(cd docker/init && cargo test && cargo clippy -- -D warnings)   # container entrypoint
```

Conventions:

- Packages export a `source` condition pointing at `src/*.ts`; Node runs it via
  type stripping (`node --conditions=source …`), so code must use erasable
  TypeScript only and `.ts` extensions in relative imports.
- `protocol`, `core` and `runtime-*` are environment-agnostic (they also run in
  browsers): Web APIs only. Their tsconfigs omit Node types and ESLint rejects
  `node:*` imports and Node globals there. Node-specific code goes in `packages/node`.
- Data crossing a trust or process boundary is validated with zod; schemas live
  in `packages/protocol` and share their names with their inferred types.
- Unit tests live in `packages/*/test/*.test.ts`, integration tests in
  `packages/*/test/integration/`, each with its own tsconfig (Node types enabled).
