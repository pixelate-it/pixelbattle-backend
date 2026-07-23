# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Backend for [pixelbattle.fun](https://pixelbattle.fun/) — a real-time collaborative pixel-art canvas ("r/place"-style game). Fastify HTTP/WebSocket server on Bun, MongoDB for persistence, protobuf-encoded binary WebSocket protocol for pixel placement, and a custom binary format for full canvas history recording/replay.

## Commands

Runtime is **Bun**, not Node — use `bun run`, not `npm`/`node`.

```bash
bun install                  # install deps
bun run dev                  # dev server with --watch, pretty logging
bun run prod                 # production entrypoint (src/core/index.ts)
bun run proto:generate       # regenerate src/proto/proto.js + .d.ts from proto/ (also runs pbts)
bun run proto:generate:build # same, without pbts types (used in Docker build)
```

There is no test suite and no lint script configured. Formatting is via Prettier (`.prettierrc`: 4-space indent, no trailing commas, double quotes) — run `bunx prettier --write .` if needed. Type-check with `bunx tsc --noEmit`.

Two git submodules must be initialized (`git submodule update --init`):

- `proto/` → `pixelate-it/pixelbattle-protobuf` (protobuf schema source)
- `shared/` → `pixelate-it/pixelbattle-shared` (imported as `@shared`, e.g. `Snowflake` ID generator)

Local dev needs a `.env` (see `.env.example`) with an EC keypair for JWT (`ES256`) and a MongoDB connection string. `flake.nix` provides a Nix devshell pinning Bun 1.3.14 if used.

## Architecture

### Plugin boot sequence (`src/core/index.ts`)

The app is a tree of Fastify plugins (via `fastify-plugin`) registered **in this exact order** in `src/core/index.ts`, because later plugins depend on decorators/hooks earlier ones attach to the Fastify instance:

```
plugins → avatars → repository → game → canvas → bans → errorHandler → oauth2 → websocket → hooks → routes
```

Each plugin lives in `src/core/app/*.ts` and is re-exported from `src/core/app/index.ts`. Notable ones:

- **`plugins`** — helmet, CORS, cookies, `@fastify/jwt` (ES256, keys loaded from `config.security.jwt`), global rate limiting.
- **`repository`** — connects `MongoClient`, decorates `app.repository` with one `BaseRepository` subclass per collection (`games`, `users`, `tags`, `bans`, `sessions`).
- **`game`** — upserts the single game-config document (fixed `_id`) and decorates `app.game`.
- **`canvas`** — builds the in-memory canvas (`CanvasService`) and its append-only recording log (`RecordingService`), decorates `app.canvas`.
- **`websocket`** — registers the `/socket` route and the proof-of-work handshake (see below).
- **`hooks`** — a `preSerialization` hook that recursively rewrites every response payload's `_id` → `id` and `Date` → epoch ms.
- **`routes`** — mounts all module route trees under their prefixes (`/pixels`, `/game`, `/auth`, `/bans`, `/moderators`, `/users`).

Plugins declare `dependencies: [...]` in their `fastify-plugin` options — Fastify enforces load order from these, but `src/core/index.ts` still registers them sequentially by hand, so keep both in sync when adding a new plugin.

### Module layout (`src/modules/*`)

Each feature module follows the same shape: `entity.ts` (Mongo document type + enums), `repository.ts` (extends `BaseRepository`), `service.ts` (business logic, optional), `routes/*.route.ts` + `routes/index.ts` (Fastify `RouteOptions` objects, one per file), `index.ts` (barrel export). Route files are plain exported `RouteOptions` objects registered via `app.route(...)`, not `app.get/post` calls — this keeps schema/handler colocated and testable in isolation.

`src/core/database/base.repository.ts` (`BaseRepository<T, K>`) is the shared data-access layer: constructor takes `cacheKeys` (first = primary key, rest = secondary lookup keys) and wraps Mongo `findOne`/`updateOne`/`deleteOne`/`insertOne` with an in-memory TTL cache (`base.cache.ts`, default 60s). Secondary-key cache entries store a pointer string to the primary-key entry rather than duplicating the document. Extend this instead of writing raw `collection.find` for anything cacheable.

IDs are Snowflake-style bigints (`@shared`'s `Snowflake`, seeded from `config.workerId`), not Mongo ObjectIds. `BigInt.prototype.toJSON` is patched in `src/core/extends.ts` (imported first in `src/core/index.ts`) so bigints serialize as strings in JSON responses.

### Auth flow

JWT is verified per-request by the `bindUser` hook (`src/core/hooks/bindUser.ts`), which sets `request.user` (nullable) — it does **not** reject unauthenticated requests. Two composable hooks build on it:

- `authRequired` — 401s if `request.user` is null.
- `minUserRole` — 403s (`NotEnoughPrivilegesError`) if `request.user.role` is below `options.minRole`. Roles are the `UserRole` enum in `src/modules/users/entity.ts` (`User < Academy < Moderator < Admin`); note the gap of reserved unused values between `User` and `Academy`.

OAuth2 login (`src/modules/auth`) supports Discord, Google, Twitch, GitHub via `@fastify/oauth2`, one helper per provider in `helpers/`. Each provider's callback route upserts into `UserRepository` keyed by `connections.<provider>`.

### Canvas + WebSocket protocol

The canvas is not stored pixel-by-pixel in Mongo during normal operation — it lives entirely in memory (`CanvasService.colors`, a flat `Uint8ClampedArray`, plus a `pixels: Map<number, PixelMeta>` for author/tag metadata) and is periodically flushed:

- `CanvasService.sync()` runs on `config.syncTime` (15s) and hands changed pixel IDs to `RecordingService`, which appends length-prefixed protobuf `RecordingChunk` records (deltas + periodic keyframes) to a `.pbr` file under `config.recording.dir`. On boot, `RecordingService.recover()` replays the newest `.pbr` file to rebuild in-memory state — so canvas state survives restarts via the recording log, not the database.
- `CanvasService.buildImage()` re-renders the full PNG every 1s (`cachedImage`) for the HTTP image-serving routes; `buildRegion()` crops a sub-image on demand (used for avatar cropping).

WebSocket protocol lives at `/socket` (`src/core/app/websocket.ts`) and is fully binary protobuf (`common.v1.Envelope`, generated into `src/proto/`, re-exported with friendlier names from `src/proto/index.ts`). Connection lifecycle:

1. Server sends a JSON proof-of-work challenge (`src/utils/pow.ts`) immediately on connect.
2. Client's first message must be JSON `{ nonce }` solving the PoW within `pow.TIMEOUT`, or the socket is closed (1008).
3. After that, all messages must be binary, size-bounded (8–256 bytes), and carry a `timestamp` within `config.security.websocket.maxPastDrift`/`maxFutureDrift` of server time, or the socket is closed (1003/1007).
4. Valid envelopes are dispatched by `Envelope.client.op` through a `WebSocketOperation` map (`src/core/app/types.ts`) — currently `ping` (`@modules/root`) and `pixel` (`@modules/canvas/operations/pixel.op.ts`). Add new realtime operations by exporting a `{ payload, handler }` object and adding it to the `list` array in `websocket.ts`.

Connected sockets are tracked in the module-level `clients` export (`clients.all: Set<WebSocket>`, `clients.auth: Map<bigint, WebSocket>` for one-socket-per-user, closing the previous connection on reconnect). `src/utils/broadcast.ts` fans a message out to `clients.all`. Errors thrown from an operation handler that are instances of `WebSocketError` (`src/core/errors/websocket/`) are caught and sent back to the originating socket as an error envelope; anything else is logged and swallowed (the socket is not closed).

Pixel placement (`pixel.op.ts`) is the reference implementation for a WebSocket operation: validates the session is still live (not just JWT-valid — checks the `sessions` collection so revoked sessions are rejected mid-connection), enforces per-user cooldown (`src/utils/cooldown.ts`, bypassed for `UserRole.Academy+`), bounds-checks the pixel ID against canvas dimensions, writes through `CanvasService.setPixel`, then unicasts a correlated ack to the sender and broadcasts an uncorrelated copy to everyone else.

### Errors

Two parallel error hierarchies, both extending abstract base classes with `statusCode`/`message`/`data`:

- `src/core/errors/api/**` (`ApiError`) — thrown from HTTP route handlers, caught by the `errorHandler` plugin's `setErrorHandler`, serialized to `{ statusCode, code, message, details }` (code = class name minus `"Error"` suffix; 500s are masked to generic "Internal Server Error" outside `NODE_ENV=development`).
- `src/core/errors/websocket/**` (`WebSocketError`) — thrown from WebSocket operation handlers, caught inline in `websocket.ts` and mapped to a protobuf error envelope (`buildError`, which special-cases `cooldown`/`bounds` fields in `err.data`).

Each error is one class per file, grouped by domain (`auth/`, `bans/`, `entities/`, `game/`, `rate-limit/`, `user/`, `validation/` under `api/`; `pixel/`, `user/` under `websocket/`), re-exported through the domain's `index.ts`. Follow this pattern for new errors rather than throwing generic `Error`/`ApiError` subclasses inline.

### Path aliases (`tsconfig.json`)

`@core/*`, `@modules/*`, `@utils`, `@utils/*`, `@types`, `@proto`, `@shared` — always use these instead of relative `../../` imports.

### Config

All runtime config is centralized in `src/core/config.ts` as a single `config` object reading from `import.meta.env` (Bun's env access) — do not read `process.env` directly elsewhere except where Bun-specific globals are required (e.g. `NODE_ENV`/`LISTEN_PORT` checks in `src/core/index.ts`).
