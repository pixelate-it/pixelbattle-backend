FROM oven/bun:1.4-alpine AS builder

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile

COPY src ./src
COPY molten ./molten
COPY shared ./shared
COPY proto ./proto

RUN bun run proto:generate:build


FROM oven/bun:1.4-alpine

LABEL org.opencontainers.image.licenses="MPL-2.0"

RUN apk add --no-cache libstdc++ libgcc tini

ENV NODE_ENV=production

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production

# src carries the proto.js/.d.ts the builder stage generated - molten itself
# (the ore/*.proto schema source) isn't needed once that codegen is done.
COPY --from=builder /app/src ./src
COPY assets ./assets
COPY shared ./shared
COPY proto ./proto

# Include the project notices and the recording schemas used for generation.
COPY LICENSE README.md ./
COPY molten/LICENSE ./molten/LICENSE
COPY molten/ore/*.proto ./molten/ore/

# The same image serves both modes. Protected deployments mount the pinned
# module read-only at /app/anticheat/src and set ANTICHEAT_MODE=required.

# Without an init, bun runs as PID 1 - and the kernel does not apply a
# signal's default disposition to PID 1 unless it explicitly handles that
# signal, which bun does not for SIGTERM. `docker stop`/`compose down` sends
# SIGTERM, gets silently ignored, and waits out the full 10s grace period
# before SIGKILL - every time. tini is a real child of PID 1 instead and
# forwards the signal normally, so a stop is a stop.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["bun", "run", "./src/core/index.ts"]
