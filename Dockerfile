# syntax=docker/dockerfile:1
#
# The relay, in an image that needs nothing but its environment.
#
#   docker build --platform linux/amd64 -t pi-slack-signal .
#
# Two stages: one compiles `packages/relay/src/main.ts` into a single binary from
# the workspace lockfile, the other carries that binary on distroless. There is
# no runtime, no package manager and no shell in the final image, so the only
# writable thing a container needs is `/tmp` — and nothing here writes even that.
#
# The workflow publishes `linux/amd64`. The build still honours buildx's
# `TARGETARCH`, so `--platform linux/arm64` works by hand: Bun cross-compiles,
# so no emulator is needed.

# --- build -------------------------------------------------------------------
FROM oven/bun:1.4.4-debian AS build
WORKDIR /src

# The lockfile is copied first so a source-only change reuses this layer.
COPY package.json bun.lock tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
COPY packages/extension/package.json packages/extension/
RUN bun install --frozen-lockfile --ignore-scripts

COPY packages ./packages
COPY scripts ./scripts
RUN mkdir -p /out && OUT=/out/relay bun run scripts/build-relay.ts

# --- runtime -----------------------------------------------------------------
FROM gcr.io/distroless/cc-debian12:nonroot

# The image's whole interface: one binary, five variables, one port.
COPY --from=build --chown=65532:65532 /out/relay /relay

# `distroless:nonroot` is uid/gid 65532 with no home and no shell. Nothing in the
# relay writes to disk, so a read-only root filesystem is the normal way to run
# it, and no volume is mounted: all state is in Valkey.
USER 65532:65532
ENV NODE_ENV=production \
    PORT=7777
EXPOSE 7777

ENTRYPOINT ["/relay"]
