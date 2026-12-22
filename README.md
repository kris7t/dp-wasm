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
dp-grade <assignment-dir> --bundle <dir> [options]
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
| `-b <dir>`, `--bundle <dir>`                                | Bundle the public graders for [grading in the browser](#grading-in-the-browser) instead of grading                   |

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

## Grading in the browser

Students can run an assignment's public tests in their browser before they
submit. The page serves two kinds of static files from its own origin:

- **The sandbox files**, the same for all assignments: the runner and the
  language runtimes. The image has them in `/app/sandbox`:

  ```sh
  docker create --name dp-wasm ghcr.io/kris7t/dp-wasm:main
  docker cp dp-wasm:/app/sandbox site/sandbox
  docker rm dp-wasm
  ```

- **A grading package** for each assignment: its public graders, compiled.
  `dp-grade <assignment-dir> --bundle <dir>` writes one, e.g. with the image:

  ```sh
  docker run --rm --security-opt writable-cgroups=true \
    --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --network none \
    -v "$PWD/examples/elixir/fib:/work/fib:ro" -v "$PWD/site:/work/site" \
    ghcr.io/kris7t/dp-wasm:main fib --bundle site/fib
  ```

  A grading package runs only with the runtime files it was compiled with, so
  bundle with the image whose sandbox files you serve. Compile-only files,
  such as reference solutions, are not in it.

Each is a directory with a `manifest.json` and files named by their content
under `files/`, which may be cached forever (`manifest.json` may not), each
with `.gz` and `.br` copies for servers that send precompressed files, such as
nginx with `gzip_static` and `brotli_static`. They need no CORS headers. The
page must be cross-origin isolated, with `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. With
[`@dp-wasm/browser`](packages/browser):

```ts
import { BrowserGrader, loadGradingPackage, loadSandboxAssets } from "@dp-wasm/browser";

const sandbox = await loadSandboxAssets(new URL("/sandbox/manifest.json", location.href));
const grader = await BrowserGrader.open({ sandbox });
const fib = await loadGradingPackage(new URL("/fib/manifest.json", location.href));
const result = await grader.grade(fib, "solution.exs", source);
```

The submission runs in sandboxed frames with opaque origins that can make no
requests. Its results come from the student's browser: show them, but don't
count them towards grades.

By default, the frames are `srcdoc` documents, which share a renderer process.
For stronger isolation, they can load the sandbox files' `bootstrap.html` from
other sites instead. Browsers that isolate sites then run each in a process of
its own, so a VM that crashes or exhausts its process takes down only its host
frame, and the runner grades the job again:

```ts
const grader = await BrowserGrader.open({
  sandbox,
  bootstrap: {
    workbench: "https://{id}.dp-workbench.example/bootstrap.html",
    student: "https://{id}.dp-vms.example/bootstrap.html",
    grader: "https://{id}.dp-vms.example/bootstrap.html",
    language: "https://{id}.dp-vms.example/bootstrap.html",
  },
});
```

The workbench is the frame with the coordinator and the [editor](#editing-in-the-browser),
and `language` that of the VM behind the editor. Two domains are enough: one
for the workbench, and one for all VMs. Chromium still gives each frame a
process of its own. In Firefox the VMs' frames share one, apart from the
workbench and the page; give each role a domain to separate them there too.

`{id}` is a fresh random label for each frame; a role without a URL keeps
`srcdoc` frames. Serve `bootstrap.html` there with `Content-Type: text/html`,
`Cross-Origin-Embedder-Policy: require-corp`,
`Cross-Origin-Resource-Policy: cross-origin` and `Cache-Control: no-cache`, and
update it with the sandbox files: the runner refuses a bootstrap document of
another version, so a cached copy of the old one would break grading after an
update until it expired. It needs no CSP of its own: the frame installs one
once the runner gives it its files. If the page has a CSP, its `frame-src` must
allow the workbench's URLs (and, for a `srcdoc` workbench's frame, which
inherits the page's policy, the host frames'). Chromium gives each origin a
process of its own here, and Firefox each registrable domain; WebKit doesn't
isolate frames.

The frames load without a referrer, and Chromium sends them no cookies
(`credentialless`), but Firefox and WebKit do: use domains on which nothing
sets cookies, preferably not subdomains of the page's site, whose cookies they
would get too. The workbench's domain may also send
`Content-Security-Policy: frame-ancestors` with the page's origins, so that no
other site can run code in it, and so in processes it may share with the
runner's frames. The host frames' domains must not: no `frame-ancestors` source
matches their parent, the workbench's frame, whose origin is opaque, not even
`*`.

### Editing in the browser

The same frame can hold an editor, with completion, documentation, signatures,
compile errors and formatting (Shift+Alt+F) for Elixir. This is a prototype:

```ts
const sandbox = await loadSandboxAssets(new URL("/dp-wasm/manifest.json", location.href), {
  language: true, // larger: a second Elixir bundle, with documentation
});
const grader = await BrowserGrader.open({ sandbox, container, bootstrap });
const editor = await grader.openEditor({
  runtime: "popcorn",
  source: saved,
  onChange: (source) => save(source),
});
const result = await grader.grade(assignment, "submission", await editor.source());
```

The frame can't store anything, so the page saves the text as it changes, and
sends it to the server as it would any submission. Cook the language bundle
with `npm run build:bundle:language` before building the sandbox files; the
editor only highlights without it. `npm run dev:editor` serves a page to try it
on.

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
npm run test:browser       # grades with Popcorn and SWI-Prolog in headless Chromium (needs
                           # npx playwright install --no-shell chromium; Popcorn's, the bundle)
npm run build:sandbox      # builds the in-browser runner's sandbox files into dist/sandbox
npm run build:bundle:language  # cooks packages/runtime-popcorn/bundle-language with ElixirSense, for the editor
npm run dev:editor         # serves a page with the editor (needs both bundles)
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
