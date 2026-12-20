# syntax=docker/dockerfile:1

# Grades submissions:
#   docker run --rm --security-opt writable-cgroups=true \
#     --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
#     -v "$PWD:/work" dp-wasm <assignment-dir> <submissions>... [dp-grade options]
# or, with <assignment-dir> --bundle <dir>, bundles its public graders for the
# in-browser runner, whose sandbox files are in /app/sandbox.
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
RUN mix deps.get
COPY packages/runtime-popcorn/elixir/lib lib
# Only the uncompressed assets are loaded from disk.
RUN MIX_ENV=prod mix popcorn.cook --out-dir /src/bundle \
    && find /src/bundle \( -name '*.br' -o -name '*.gz' \) -delete

# ---- Build the TypeScript packages and the in-browser runner's sandbox files ----
FROM node:26.13.1-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
# The entrypoint's Rust sources (packages/init) are built in the init stage.
COPY --exclude=init packages packages
COPY --from=bundle /src/bundle packages/runtime-popcorn/bundle
# Popcorn's notice covers its runtime: Erlang/OTP and Elixir compiled to Wasm.
# The sandbox files ship it to browsers with the runtime.
COPY --from=bundle /src/elixir/deps/popcorn/LICENSE packages/runtime-popcorn/bundle/LICENSE
# The sandbox files hold the same runtime files as dp-grade loads, so that
# the grading packages it bundles run in them.
RUN npm ci && npm run build && npm run build:sandbox -- /app/sandbox && npm prune --omit=dev

# ---- Runtime: Node only, no shell ----
FROM gcr.io/distroless/nodejs26-debian13
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /app /app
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
