# Working in dp-wasm

## Repository conventions

- Use Node.js 26 or later and run npm commands from the workspace root. Use `npm ci` for a clean install from `package-lock.json`.
- Start with [README.md](README.md) for the CLI and development workflow and [docs/architecture.md](docs/architecture.md) for package boundaries, the grading lifecycle, and the security model. [docs/assignments.md](docs/assignments.md) documents the manifest, grader libraries and results for assignment authors; keep user-facing documentation out of docs/architecture.md.
- Keep `packages/model`, `packages/core`, and `packages/runtime-*` portable across Node and browsers. Use Web APIs there and put Node hosting and filesystem code in `packages/node`. The batch CLI lives in `packages/cli`. The in-browser runner in `packages/browser` stays runtime-agnostic; each runtime's browser support lives in a `packages/browser-<runtime>` package.
- Use erasable TypeScript and explicit `.ts` extensions on relative imports. Development and tests use `node --conditions=source` to load source directly. `npm run build` uses `tsc -b` to emit `dist/`.
- Use Zod to validate data crossing trust or process boundaries. Schemas share names with their inferred types. Schemas for what callers give the core and get back (the assignment manifest and grading results) live in `packages/model`; the grader protocol, the job spec and other messages between the coordinator and VMs live in `packages/core`. Reuse these schemas instead of repeating them. Keep grading decisions in the trusted coordinator, compiled student artifacts in student VMs, and hidden graders on the server.
- Edit the Popcorn adapter in `packages/runtime-popcorn/src` and its Elixir code in `packages/runtime-popcorn/elixir`. Rebuild the generated bundle after changing Elixir code. Keep `dist/`, the cooked bundle, and other build outputs out of commits.

## Checks

Run the checks that a change can affect, not all of them after every edit:

- While editing, run only the tests of the package you're changing, e.g. `node --conditions=source --test packages/runtime-swipl/test/*.test.ts`, after `npm run build:swipl` if you changed the SWI-Prolog runtime's Prolog code.
- Before a commit, run `npm run check`. Add the integration tests if the change can affect grading across VMs or processes, and the browser tests, in Chromium only, if it can affect the in-browser runner or the editor. A change to how a VM starts or talks to its host can affect both. For changes only to documentation or comments, Prettier is enough.
- Leave Firefox, WebKit and the image to CI, unless the change is specific to them.
- Don't repeat a check that passed if nothing it covers has changed since.

How to run each:

- Run `npm run check` for Prettier, ESLint, TypeScript, and unit tests. Use `node:test` for tests in `packages/*/test/`, except for browser tests, which use Vitest in `packages/browser-*/test/browser/`, one project per runtime, with the runner's own tests, config and Node-side commands in `packages/browser/test/browser/`.
- Run `npm run build:bundle` with Elixir 1.20.4 and Erlang/OTP 29 to cook the Popcorn runtime, then run `npm run test:integration`. The integration suite skips when the bundle is missing. Then run `npm run test:browser` for the in-browser runner's tests, which use Vitest's browser mode in the Chromium that Playwright downloads: install it once with `npx playwright install --no-shell chromium`. `TEST_BROWSER=firefox` or `webkit` runs them there, as CI does on several platforms. `npm run build:sandbox` builds the runner's sandbox files; keep Vite out of what `dp-grade --bundle` loads. Elixir unit tests run in Popcorn too: run `npm run build:bundle:test`, then `npm run test:elixir`. Prolog unit tests run in SWI-Prolog Wasm as part of `npm test`; don't run either language's tests natively. The editor's tests also need `npm run build:bundle:language`, and `npm run build:manual` (with Docker) for Prolog's documentation; they skip without them. Use `examples/elixir/fib` for manual CLI checks, and `npm run dev:editor:elixir` or `dev:editor:prolog` for the editor.
- For Elixir changes, run `mix format --check-formatted` from `packages/runtime-popcorn/elixir` after fetching Mix dependencies.
- For entrypoint changes (`packages/init`, in the Cargo workspace at the repository root), use the toolchain pinned in `rust-toolchain.toml`. From the repository root, run `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`, and `cargo test --locked`.
- For image changes, build with `docker build -t dp-wasm .` and `docker build --target sandbox --output dist/sandbox .`, and run `DP_WASM_IMAGE=dp-wasm DP_WASM_SANDBOX=dist/sandbox npm run test:image`. The smoke tests expect a Linux Docker host with cgroup v2 and AppArmor. See [CI](.github/workflows/ci.yml) for the full check matrix.

## Commits

- Commit directly to `main` for now; don't create feature branches.
- Use a short imperative subject. When a body is useful, explain why the change was needed.
- End LLM-assisted commits with one `Co-Authored-By: <model name and version> <provider email>` trailer per model used, after a blank line. Use the actual model and provider attribution. Existing commits use `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
