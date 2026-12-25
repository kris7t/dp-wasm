# syntax=docker/dockerfile:1

# Grades submissions:
#   docker run --rm --security-opt writable-cgroups=true \
#     --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
#     -v "$PWD:/work" dp-wasm <assignment-dir> <submissions>... [dp-grade options]
# or, with <assignment-dir> --bundle <dir>, bundles its public graders for the
# in-browser runner. The runner's sandbox files are static files to host, not
# part of the image, but built here from the same runtime files:
#   docker build --target sandbox --output <dir> .
# Sandbox host processes must be confined in cgroups and run as users of their own.
# Before Docker 28, use --cap-add SYS_ADMIN --security-opt apparmor=unconfined instead:
# the entrypoint then makes the cgroup namespace writable itself, and drops
# CAP_SYS_ADMIN before starting the grader; see README.md.

# ---- Entrypoint helper (static musl binary, so it runs on the distroless base) ----
FROM rust:1.99.1-alpine3.24 AS init
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY packages/init/Cargo.toml packages/init/Cargo.toml
COPY packages/init/src packages/init/src
RUN cargo build --release --locked

# ---- Cook the Popcorn bundle (Popcorn 1.0.2 needs Elixir 1.20 on OTP 29) ----
FROM elixir:1.20.4-otp-29 AS bundle
WORKDIR /src/elixir
RUN mix local.hex --force && mix local.rebar --force
COPY packages/runtime-popcorn/elixir/mix.exs packages/runtime-popcorn/elixir/mix.lock ./
COPY packages/runtime-popcorn/elixir/config config
COPY packages/runtime-popcorn/elixir/patches patches
RUN mix deps.get
COPY packages/runtime-popcorn/elixir/lib/shared lib/shared
COPY packages/runtime-popcorn/elixir/lib/grading lib/grading
# Only the uncompressed assets are loaded from disk.
RUN MIX_ENV=prod mix popcorn.cook --out-dir /src/bundle \
    && find /src/bundle \( -name '*.br' -o -name '*.gz' \) -delete

# ---- Cook the editor's language bundle, with ElixirSense ----
FROM bundle AS bundle-language
COPY packages/runtime-popcorn/elixir/lib/language lib/language
RUN MIX_ENV=language mix popcorn.cook --out-dir /src/bundle-language \
    && find /src/bundle-language \( -name '*.br' -o -name '*.gz' \) -delete

# ---- Extract the editor's excerpts of the SWI-Prolog manual ----
# From the official image of the engine's version, built from the same commit:
# swipl-wasm leaves the manual out. Update it with swipl-wasm; the build
# refuses a manual of another version. `npm run build:manual` exports this stage.
FROM swipl:10.1.21@sha256:5cc79c913b60dffe0ad42bdc794880acd7c1a25b28b98745013a1fff071a6bb8 AS swipl-manual-build
COPY packages/runtime-swipl/scripts/extract-manual.pl /src/
RUN mkdir /manual && swipl /src/extract-manual.pl > /manual/manual.pl

FROM scratch AS swipl-manual
COPY --from=swipl-manual-build /manual /

# ---- Build the TypeScript packages ----
FROM node:26.13.1-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
# The entrypoint's Rust sources (packages/init) are built in the init stage.
COPY --exclude=init packages packages
COPY --from=bundle /src/bundle packages/runtime-popcorn/bundle
# Popcorn's notice covers its runtime: Erlang/OTP and Elixir compiled to Wasm.
# The sandbox files ship it to browsers with the runtime.
COPY --from=bundle /src/elixir/deps/popcorn/LICENSE packages/runtime-popcorn/bundle/LICENSE
RUN npm ci && npm run build

# ---- Build the in-browser runner's sandbox files ----
# From the same runtime files as dp-grade loads, so that the grading packages
# the image bundles run in them.
FROM build AS build-sandbox
COPY --from=bundle-language /src/bundle-language packages/runtime-popcorn/bundle-language
COPY --from=swipl-manual / packages/runtime-swipl/prolog/vendor/manual
RUN node packages/runtime-swipl/scripts/prepare-manual.mjs && npm run build:sandbox -- /sandbox
COPY LICENSE /sandbox/LICENSE
COPY --from=bundle-language /src/elixir/deps/popcorn/LICENSE /sandbox/licenses/popcorn.txt
COPY --from=bundle-language /src/elixir/deps/elixir_sense/LICENSE /sandbox/licenses/elixir_sense.txt
COPY --from=bundle-language /src/elixir/deps/toxic2/LICENSE /sandbox/licenses/toxic2.txt
RUN cp node_modules/swipl-wasm/LICENSE.txt /sandbox/licenses/swipl-wasm.txt \
    && cp packages/runtime-swipl/prolog/vendor/manual/LICENSE.txt /sandbox/licenses/swipl-manual.txt \
    && cp packages/runtime-swipl/prolog/vendor/lsp_server/LICENSE /sandbox/licenses/lsp_server.txt \
    && cp node_modules/zod/LICENSE /sandbox/licenses/zod.txt

# ---- The sandbox files alone, to export with --output (not part of the image) ----
FROM scratch AS sandbox
COPY --from=build-sandbox /sandbox /

# ---- Leave the development dependencies out of the image ----
FROM build AS production
RUN npm prune --omit=dev

# ---- Runtime: Node only, no shell ----
FROM gcr.io/distroless/nodejs26-debian13
COPY --from=production /app /app
COPY LICENSE /app/LICENSE
COPY --from=init /src/target/release/dp-wasm-init /usr/local/bin/dp-wasm-init
# Confinement is mandatory in this image: grading fails instead of running
# student code without cgroup limits, Landlock or its own unprivileged user.
ENV DP_WASM_CONFINE=cgroup DP_WASM_SANDBOX_USER=required DP_WASM_LANDLOCK=required \
    DP_WASM_SANDBOX_HELPER=/usr/local/bin/dp-wasm-init NODE_ENV=production
WORKDIR /work
# The coordinator runs under the permission model too: no network, workers or
# addons, no inspector even on SIGUSR1, and writes only to /work and its
# cgroups. It starts the sandbox processes, so it needs --allow-child-process.
ENTRYPOINT ["/usr/local/bin/dp-wasm-init", "container-init", "/nodejs/bin/node", \
    "--permission", "--allow-fs-read=*", "--allow-fs-write=/work/*", \
    "--allow-fs-write=/sys/fs/cgroup/*", "--allow-child-process", "--disable-warning=PERM0002", \
    "--disable-sigusr1", "--disallow-code-generation-from-strings", "--no-experimental-ffi", \
    "--no-experimental-sqlite", "--no-experimental-websocket", "--no-addons", \
    "/app/packages/cli/dist/main.js"]
