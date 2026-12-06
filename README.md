# dp-wasm

Sandboxed grading of student programs in WebAssembly language runtimes
(Elixir via Popcorn now, SWI-Prolog next).

- [Writing assignments](docs/assignments.md): the manifest, grader scripts,
  scoring and the results format.
- [Architecture](docs/architecture.md): the design and security model, for
  developers.

## Grading with Docker

```sh
docker run --rm --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  --network none --memory 8g --pids-limit 2048 --cpus 4 \
  -v "$PWD/fib:/work/fib:ro" ghcr.io/kris7t/dp-wasm:main \
  fib fib/submissions -j 3 --job-cpus 1 > results.json
```

The arguments after the image name go to [`dp-grade`](#dp-grade). It runs in
`/work`, so mount the assignment and submissions under it, read-only. The
results go to stdout.

The image confines each submission with cgroups, Landlock, and an unprivileged
user per sandbox process, and refuses to grade without them:

- `--cap-add SYS_ADMIN` lets the entrypoint make the container's cgroups
  writable. It drops this and every other capability except `SETUID`, `SETGID`
  and `KILL` before grading starts.
- `--security-opt apparmor=unconfined` is needed where AppArmor denies that
  (e.g. Ubuntu). The entrypoint restores the runtime's default profile before
  grading starts.
- `--network none`, `--memory`, `--pids-limit` and `--cpus` bound the container
  as a whole. Size them for the concurrency, with `--cpus` above `-j` ×
  `--job-cpus`.

**Without Landlock** (an older kernel or a restrictive container runtime), add
`-e DP_WASM_LANDLOCK=auto`. Sandbox processes can then read anything their
user can, so mount the files under a directory that the sandbox users can't
traverse; read-only mounts are still readable.

**Without cgroups**, add `-e DP_WASM_CONFINE=auto`. The container then needs no
extra privileges:

```sh
docker run --rm --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --network none --memory 8g --pids-limit 2048 --cpus 4 -e DP_WASM_CONFINE=auto \
  -v "$PWD/fib:/work/fib:ro" ghcr.io/kris7t/dp-wasm:main fib fib/submissions
```

A submission that exhausts memory is then only stopped at the container's
limit, where the kernel prefers to kill sandbox processes.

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
| `--student-isolation <mode>`<br>`--grader-isolation <mode>` | Override the assignment's [isolation](docs/assignments.md#isolation): `vm`, `reset` or `none`                        |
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
npm run grade -- examples/fib examples/fib/submissions
npm run check              # format:check + lint + build + unit tests
npm run test:integration   # grades examples/fib with real VMs (needs the bundle)
npm run format             # Prettier
(cd packages/runtime-popcorn/elixir && mix format)
(cd docker/init && cargo test && cargo clippy -- -D warnings)   # container entrypoint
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
  (cd docker/init && cargo build --locked)
  DP_WASM_SANDBOX_HELPER="$PWD/docker/init/target/debug/dp-wasm-init" \
    DP_WASM_LANDLOCK=required npm run grade -- examples/fib examples/fib/submissions/good.exs
  ```

`--confine cgroup`, `--sandbox-user required` and `DP_WASM_LANDLOCK=required`
make each layer mandatory.
