# dp-wasm

Sandboxed grading of student programs in WebAssembly language runtimes
(Elixir via Popcorn now, SWI-Prolog next). See [ARCHITECTURE.md](ARCHITECTURE.md)
for the design and the findings of the proof of concept it is based on.

## Setup

Requires Node.js 24 or later, and Elixir 1.20.4 on Erlang/OTP 29 to build the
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
one-line summary per submission on stderr. Options: `-j <n>` grades `n`
submissions in parallel (default 2), `-g <name>` selects the graders to run
(repeatable or comma-separated; default: all, in manifest order; only their
tests are scored), and `--debug` shows the sandbox host processes' stderr.

Sandbox host processes are confined in cgroups when a delegated cgroup v2
subtree is available (`--confine auto|cgroup|none`); on systemd hosts, run
`systemd-run --user --scope -p Delegate=yes npm run grade -- …` to get one.
When running as root, they run as `nobody` (`--sandbox-user`; `required`
fails unless that is possible). Both settings can also come from
`DP_WASM_CONFINE` and `DP_WASM_SANDBOX_USER`, e.g. to make them mandatory in a
container image. The first line on stderr reports the confinement in effect.

An assignment is a directory with an `assignment.json` and grader scripts; see
[examples/fib](examples/fib) and the "Grader libraries" section of the architecture.

## Development

```sh
npm run check              # format:check + lint + build + unit tests
npm run test:integration   # grades examples/fib with real VMs (needs the bundle)
npm run build              # tsc -b → packages/*/dist
npm run lint               # ESLint (typescript-eslint strictTypeChecked)
npm run format             # Prettier
(cd packages/runtime-popcorn/elixir && mix format)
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
