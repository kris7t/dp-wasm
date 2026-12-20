# dp-wasm

[![CI](https://github.com/kris7t/dp-wasm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kris7t/dp-wasm/actions/workflows/ci.yml?query=branch%3Amain)
[![Container image](https://img.shields.io/badge/ghcr.io-kris7t%2Fdp--wasm-blue?logo=docker&logoColor=white)](https://github.com/kris7t/dp-wasm/pkgs/container/dp-wasm)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Sandboxed grading of student programs in WebAssembly language runtimes
(Elixir via Popcorn and SWI-Prolog).

- [Writing assignments](docs/assignments.md): the manifest, grader scripts,
  scoring and the results format.
- [Architecture](docs/architecture.md): the design and security model, for
  developers.
- Elixir examples include [Fibonacci](examples/elixir/fib) and
  [Jailbreak](examples/elixir/jailbreak).
- Prolog examples include [Fibonacci](examples/prolog/fib) and
  [scheduling with CLP(FD)](examples/prolog/schedule).

## Grading with Docker

```sh
docker run --rm --security-opt writable-cgroups=true \
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --network none --memory 12g --pids-limit 2048 --cpus 8 \
  -v "$PWD/examples/elixir/fib:/work/fib:ro" ghcr.io/kris7t/dp-wasm:main \
  fib fib/submissions -j 3 > results.json
```

The arguments after the image name go to [`dp-grade`](#dp-grade). It runs in
`/work`, so mount the assignment and submissions under it, read-only. The
results go to stdout, or with `-o` to a file under `/work`, the only place the
grader may write.

The image confines each submission with cgroups, Landlock, and an unprivileged
user per sandbox process, and refuses to grade without them:

- `--security-opt writable-cgroups=true` (Docker 28 or later) makes the
  container's own cgroups writable, so the grader can give each submission
  cgroups of its own. The container still can't change its own limits.
- `SETUID`, `SETGID` and `KILL` are the only capabilities the grader needs: to
  run sandbox processes as users of their own, and to stop hung ones.
- `--network none`, `--memory`, `--pids-limit` and `--cpus` bound the container
  as a whole. Size them for the concurrency: each job uses 2 CPUs
  (`--job-cpus`) and, at the default memory limits, up to about 3 GiB, so leave
  `--cpus` above `-j` × `--job-cpus` and `--memory` above `-j` × 3g.

**Before Docker 28**, replace the first two lines with
`docker run --rm --cap-add SYS_ADMIN --security-opt apparmor=unconfined`. The
entrypoint then makes the cgroups writable itself. Before grading starts, it
drops every capability but the three above and restores the default AppArmor
profile.

**Without Landlock** (an older kernel or a restrictive container runtime), add
`-e DP_WASM_LANDLOCK=auto`. Sandbox processes can then read anything their
user can, so mount the files under a directory that the sandbox users can't
traverse; read-only mounts are still readable.

**Without cgroups**, replace `--security-opt writable-cgroups=true` with
`-e DP_WASM_CONFINE=auto`. A submission that exhausts memory is then only
stopped at the container's limit, where the kernel prefers to kill sandbox
processes.

Images are tagged `main`, by release version (e.g. `1.2.3` and `1.2`) and by
commit. To build one, run `docker build -t dp-wasm .`.

## dp-grade

```
dp-grade <assignment-dir> <submission-file-or-dir>... [options]
```

A submission is a file, or each file with the submission's extension in a
directory. Results identify it by its path as given, so one directory per
student works.

| Option                                                      | Meaning                                                                                                              |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `-o <file>`                                                 | Write the results to `<file>`, readable only by you, instead of stdout                                               |
| `-j <n>`                                                    | Grade `n` submissions in parallel (default 1)                                                                        |
| `--job-cpus <n>`                                            | CPUs per submission when confined (default 2); keep `-j` × `--job-cpus` below the CPUs available                     |
| `-g <name>`                                                 | Run only these graders (repeatable or comma-separated); only their tests are scored                                  |
| `--student-isolation <mode>`<br>`--grader-isolation <mode>` | Override the assignment's [isolation](docs/assignments.md#isolation): `process`, `vm`, `reset` or `none`             |
| `--glob`                                                    | Expand quoted glob patterns such as `'submissions/*/fib.ex'` in dp-grade itself, without a command-line length limit |
| `--debug`                                                   | Show the sandbox processes' stderr                                                                                   |

`dp-grade --help` lists the sandboxing options too; the Docker image sets
them.

stderr gets a summary line per submission with its score and verdict. When
grading a single submission, it also explains each test that didn't fully pass.
Control and bidirectional characters are escaped, so a submission can't mess
with your terminal.

| Exit code  | Meaning                                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0          | Every submission was graded, whatever its verdict                                                                                                                                       |
| 1          | Something needs a look at the grading rather than the submission: an infrastructure error, an unreadable submission, or a test with a grader error or timeout, or one that couldn't run |
| 2          | Invalid options                                                                                                                                                                         |
| 130 or 143 | Stopped by Ctrl+C or SIGTERM (`docker stop`); the results so far are written                                                                                                            |

A second Ctrl+C or SIGTERM stops at once, without writing results.

### Results

The results are for teachers only: they contain hidden test names, grader
feedback and student output. Each submission gets its score, a score and
verdict per grader, and a result for each test; see
[Results](docs/assignments.md#results) for the format.

A verdict is `passed`, `failed` (a required test or minimum score wasn't met),
`error` (something went wrong that wasn't the submission's doing) or `none`
(the graders set no criteria). It doesn't change the scores.

## Development

Requires Node.js 26 or later. Building the Popcorn runtime bundle needs Elixir
1.20.4 on Erlang/OTP 29.

```sh
npm ci
npm run build:bundle       # cooks packages/runtime-popcorn/bundle
npm run build:swipl        # prepares SWI-Prolog Wasm and compiles both runtime QLFs
npm run grade -- examples/elixir/fib examples/elixir/fib/submissions
npm run check              # format:check + lint + build + unit tests
npm run test:integration   # grades with real Prolog and Popcorn VMs (Popcorn needs the bundle)
npm run test:browser       # grades with Popcorn in headless Chromium (needs the bundle and
                           # npx playwright install --no-shell chromium)
npm run dev -w @dp-wasm/browser-popcorn   # serves the in-browser runner; grade with dpWasm.grade(job) in the console
npm run build:bundle:test  # cooks packages/runtime-popcorn/bundle-test with StreamData and the ExUnit runner
npm run test:elixir        # runs the ExUnit files in a Popcorn VM from the test bundle
npm run format             # Prettier
(cd packages/runtime-popcorn/elixir && mix format)
cargo test && cargo clippy -- -D warnings   # container entrypoint (packages/init)
docker build -t dp-wasm . && DP_WASM_IMAGE=dp-wasm npm run test:image
```

See [Repository layout](docs/architecture.md#repository-layout) for the packages
and conventions.

### Sandboxing outside Docker

Grading natively is for development: it falls back to whatever confinement is
available, and the first line on stderr says what that is. To get the layers
the image has:

- **cgroups** need a delegated cgroup v2 subtree. On systemd hosts, run
  `systemd-run --user --scope -p Delegate=yes npm run grade -- …`.
- **Sandbox users** need running as root on Linux.
- **Landlock and seccomp** need the sandbox helper:

  ```sh
  cargo build --locked
  DP_WASM_SANDBOX_HELPER="$PWD/target/debug/dp-wasm-init" \
    DP_WASM_LANDLOCK=required npm run grade -- examples/elixir/fib examples/elixir/fib/submissions/good.exs
  ```

`--confine cgroup`, `--sandbox-user required` and `DP_WASM_LANDLOCK=required`
make each layer mandatory.

## License

Copyright 2026 Kristóf Marussy. Licensed under the [Apache License 2.0](LICENSE).
