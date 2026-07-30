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
bun run proto:generate       # regenerate src/proto/proto.js + .d.ts from proto/ + molten/ore (also runs pbts)
bun run proto:generate:build # same, without pbts types (used in Docker build)
bun run typecheck            # tsc --noEmit
bun run test                 # bun test (see below)
```

Tests run on Bun's built-in runner (`bun test`, Jest-compatible `bun:test` — includes `setSystemTime` for fake-clock control). Coverage is the pure-logic layer, not the whole app: `src/utils/cooldown.test.ts` (`Cooldown` + `EscalatingLockout`), `src/utils/pow.test.ts` (difficulty scaling + nonce check), `src/utils/generator/temporary-id.test.ts`, `src/core/database/base.repository.test.ts` (cache sequencing, via a hand-rolled `FakeCollection`), `src/modules/canvas/canvas.test.ts` (anchor maths + the resize remap), `src/modules/canvas/record.test.ts` (the on-disk format, against a temp dir — it points `config.recording.dir` at one, which works because that field is read at call time), `src/modules/game/service.test.ts` (the lifecycle state machine, against an in-memory stand-in for `GameRepository` whose `updateOne` honours a `status` filter, since conditional updates are how the service claims a game), `src/modules/canvas/reader.test.ts` + `replay.test.ts` + `rollback.test.ts` (the streaming reader, the time-travel cursor, and what a rollback restores — all fed hand-built event streams, no filesystem), `src/modules/tags/service.test.ts` + `routes.test.ts`, and `src/modules/stats/aggregate.test.ts` + `heatmap.test.ts` + `achievements.test.ts` + `service.test.ts` (the last writes a real `.mltn` into a temp dir and runs the whole job, including a second pass that must produce identical rows). When touching those modules, keep the tests green. Bun quirk to know: `setSystemTime(new Date(0))` doesn't actually engage fake time — always use a non-zero base timestamp. CI (`.github/workflows/test.yml`) runs `proto:generate` → `cp .env.example .env` → `typecheck` → `test` on every push (needs a submodule PAT).

`BENCHMARKS.md` records measured canvas performance — season loading, per-pixel memory, PNG encode, keyframe size, and the cost of an expansion — plus where the remaining hot spots are. Check it before changing `CanvasService`'s data structures or `record.ts`'s write path.

No lint script is configured. Formatting is via Prettier (`.prettierrc`: 4-space indent, all trailing commas, double quotes) — run `bunx prettier --write .` if needed.

Three git submodules must be initialized (`git submodule update --init`):

- `proto/` → `pixelate-it/pixelbattle-protocol` (protobuf schema source **and** the shared WebSocket close-code contract, imported as `@protocol` — see below; formerly named `pixelbattle-protobuf`)
- `shared/` → `pixelate-it/pixelbattle-shared` (imported as `@shared`, e.g. `Snowflake` ID generator)
- `molten/` → `pixelate-it/molten` (the `.mltn` canvas-recording binary format, `molten.ore`; `.pbr`/`record.v1` is the legacy extension it migrates from. Its `molten/ore/*.proto` schemas are compiled into `src/proto/` alongside the app protocol by `proto:generate`. Changing them means editing the submodule, running `make proto` there for the Go side — needs `protoc`+`protoc-gen-go`, e.g. `nix shell nixpkgs#protobuf nixpkgs#protoc-gen-go` — and `bun run proto:generate` here)

Local dev needs a `.env` (see `.env.example`) with an EC keypair for JWT (`ES256`) and a MongoDB connection string. `flake.nix` provides a Nix devshell pinning Bun 1.3.14 if used.

## Architecture

### Plugin boot sequence (`src/core/index.ts`)

The app is a tree of Fastify plugins (via `fastify-plugin`) registered **in this exact order** in `src/core/index.ts`, because later plugins depend on decorators/hooks earlier ones attach to the Fastify instance:

```
plugins → avatars → repository → game → canvas → bans → errorHandler → stats → oauth2 → websocket → hooks → routes
```

Each plugin lives in `src/core/app/*.ts` and is re-exported from `src/core/app/index.ts`. Notable ones:

- **`plugins`** — helmet, CORS, cookies, `@fastify/jwt` (ES256, keys loaded from `config.security.jwt`), global rate limiting.
- **`repository`** — connects `MongoClient`, decorates `app.repository` with one `BaseRepository` subclass per collection (`games`, `users`, `tags`, `bans`, `sessions`).
- **`game`** — builds `GameService` (`app.games`) and decorates `app.game` as a **getter** onto `app.games.current`, so every reader sees the live game rather than a boot-time snapshot. It only resolves documents here; the scheduler is armed later by the `canvas` plugin via `app.games.attach(canvas)`, because starting a game needs a canvas to reset and a recording to roll.
- **`canvas`** — builds the in-memory canvas (`CanvasService`) and its append-only recording log (`RecordingService`), decorates `app.canvas`.
- **`websocket`** — registers the `/socket` route and the proof-of-work handshake (see below).
- **`hooks`** — a `preSerialization` hook that recursively rewrites every response payload's `_id` → `id` and `Date` → epoch ms.
- **`routes`** — mounts all module route trees under their prefixes (`/pixels`, `/game`, `/auth`, `/bans`, `/moderators`, `/users`, `/tags`, `/stats`).

Plugins declare `dependencies: [...]` in their `fastify-plugin` options — Fastify enforces load order from these, but `src/core/index.ts` still registers them sequentially by hand, so keep both in sync when adding a new plugin.

### Module layout (`src/modules/*`)

Each feature module follows the same shape: `entity.ts` (Mongo document type + enums), `repository.ts` (extends `BaseRepository`), `service.ts` (business logic, optional), `routes/*.route.ts` + `routes/index.ts` (Fastify `RouteOptions` objects, one per file), `index.ts` (barrel export). Route files are plain exported `RouteOptions` objects registered via `app.route(...)`, not `app.get/post` calls — this keeps schema/handler colocated and testable in isolation.

`src/core/database/base.repository.ts` (`BaseRepository<T, K>`) is the shared data-access layer: constructor takes `cacheKeys` (first = primary key, rest = secondary lookup keys) and wraps Mongo `findOne`/`updateOne`/`deleteOne`/`insertOne` with an in-memory TTL cache (`base.cache.ts`, default 60s). Secondary-key cache entries store a pointer string to the primary-key entry rather than duplicating the document. Cache writes are stamped with a monotonic sequence number so a stale in-flight response (read or write) can't clobber a newer one regardless of event-loop finish order — reads capture their sequence _at issue time_, so a slow read that started before a delete can't resurrect the deleted document. Extend this instead of writing raw `collection.find` for anything cacheable. Note: secondary cache keys must be unique per document (e.g. `BanRepository` deliberately does **not** cache by `player`, since a player can have many bans — it uses a fresh `findActiveByPlayer` DB query instead).

IDs are Snowflake-style bigints (`@shared`'s `Snowflake`, seeded from `config.workerId`), not Mongo ObjectIds. `BigInt.prototype.toJSON` is patched in `src/core/extends.ts` (imported first in `src/core/index.ts`) so bigints serialize as strings in JSON responses.

### Auth flow

JWT is verified per-request by the `bindUser` hook (`src/core/hooks/bindUser.ts`), which sets `request.user` (nullable) — it does **not** reject unauthenticated requests. Two composable hooks build on it:

- `authRequired` — 401s if `request.user` is null.
- `minUserRole` — 403s (`NotEnoughPrivilegesError`) if `request.user.role` is below `options.minRole`. Roles are the `UserRole` enum in `src/modules/users/entity.ts` (`User < Academy < Moderator < Admin`); note the gap of reserved unused values between `User` and `Academy`.

OAuth2 login (`src/modules/auth`) supports Discord, Google, Twitch, GitHub via `@fastify/oauth2`, one helper per provider in `helpers/`. Each provider's callback route upserts into `UserRepository` keyed by `connections.<provider>`.

### Canvas + WebSocket protocol

The canvas is not stored pixel-by-pixel in Mongo during normal operation — it lives entirely in memory (`CanvasService.colors`, a flat `Uint8ClampedArray`, plus a `pixels: Map<number, PixelMeta>` for author/tag metadata) and is periodically flushed:

- `CanvasService.sync()` runs on `config.syncTime` (15s) and hands changed pixel IDs to `RecordingService`, which appends length-prefixed protobuf `RecordingChunk` records to a `.mltn` file under `config.recording.dir`, one file per game. On boot, `RecordingService.recover()` streams the newest file and replays it to rebuild in-memory state — so canvas state survives restarts via the recording log, not the database.
- **A recording is: one `Header`, one sizing `Keyframe`, then deltas — plus one `Keyframe` per canvas expansion.** There are deliberately no periodic keyframes: the renderer only consumes deltas, and repeated full-canvas snapshots dominated the file size. Consequences to respect when touching `record.ts`:
    - The `Header` carries everything fixed for the whole recording (`version`, `name`, `started_at`, `game_id`, `cooldown`, `ends_at`) but **not** width/height, since those can change mid-recording. The first `Keyframe` establishes the size; molten's `format.ReadHeader` refuses a file without it. Legacy `.pbr`/`record.v1` files put the size on the `Header` instead, and `recover()` honours that fallback exactly like molten's `format.InitialSize`.
    - A keyframe carrying width+height is molten's **only** resize signal — it rebuilds its image from scratch and cuts a new video segment (`out.mp4`, `out-2.mp4`, …). So routine keyframes must never repeat the dimensions, and a resize keyframe must carry the whole canvas.
    - Keyframes are sparse: pixels that are white with no author/tag are skipped, because molten fills a resized canvas with white anyway.
    - A resize keyframe is **one chunk**, and anything past 64 MiB is rejected as corrupt by both `readChunks` and molten's reader — which truncates the recording from that offset on. `MAX_CANVAS_AREA` in `src/modules/canvas/types.ts` (1.5M pixels) is what keeps a fully-painted canvas under that ceiling; `POST /game` and `POST /game/expand` both enforce it on top of the per-axis 4096 bound.
    - Deltas are the only fsync point now (`datasync()` per `writeDelta`), bounding crash loss to one 15s tick.
    - `recover()` refuses a file whose header names a **different** `game_id` (a database reset or restore leaves the old season's `.mltn` behind, and replaying it would resurrect dead art and — via `attach()` — its dimensions); it rolls a fresh recording instead. Legacy files carry no game id and are still trusted. Before appending, `init()` truncates anything past the last chunk that parsed, since a half-written tail is a wall every reader stops at — including the deltas written after it.
- **Expansion** (`CanvasService.resize(width, height, anchor)`) is grow-only and synchronous, so it is atomic against `setPixel`. `anchor` (`top-left`/`top-right`/`bottom-left`/`bottom-right`/`center`, see `anchorOffset` in `src/modules/canvas/types.ts`) decides where existing art lands. Because pixel ids are `y * width + x`, changing the width re-addresses every pixel — `GameService.expand()` therefore runs flush → resize → resize-keyframe inside a single `canvas.exclusive()` so a `sync()` can't encode old ids against the new width. `exclusive()` is the canvas' serial task queue; `sync()` takes it, `flush()` assumes the caller already holds it.
- `CanvasService.buildImage()` re-renders the full PNG every 1s (`cachedImage`) for the HTTP image-serving routes; `buildRegion()` crops a sub-image on demand (used for avatar cropping).

### Game lifecycle (`src/modules/game`)

Games are scheduled rows, not a fixed config document. `GameService` (`src/modules/game/service.ts`, modelled on `BanService`) owns the schedule and ticks every `config.game.tickMs` (15s) to start games whose `startsAt` has arrived, end games whose `endsAt` has passed, and retry Discord pushes that failed earlier.

- `MongoGame.status` is a `GameStatus` enum (`Scheduled`/`Running`/`Ended`/`Cancelled`) replacing the old unenforced `ended` boolean. It **is** enforced: `pixel.op.ts` throws `GameNotRunningError` and `POST /pixels/fill` throws `EndedError` unless the game is `Running`.
- Between seasons the canvas stays in memory and keeps being served — `current` remains pointed at the last `Ended` game (`findLastEnded` orders by `endedAt`, not `startsAt`: a long season can start first and finish last). Starting the next game is what blanks it (`canvas.reset`) and rolls a new recording (`recording.roll`).
- **The scheduler runs concurrently with every admin route, so status is never trusted from a prior read.** `tick()` holds a re-entrancy flag (a tick can outlast `tickMs` — canvas work plus Discord round-trips), `start()` claims its game with `updateOne({ _id, status: Scheduled }, …)` and rolls the status back if the canvas work throws, and `cancel()`/`edit(..., requireStatus)` do the same, returning `null` when the game moved on so the route can 409. A plain check-then-act here is how a _running_ season gets cancelled out from under itself.
- `resolveCurrent()` prefers, in order: the `Running` game, the last `Ended` one, the next `Scheduled` one, and only then bootstraps from `config.game.*` — so `app.game` is never null and a pre-scheduled first season isn't shadowed by an invented one. Pre-scheduling documents are migrated on boot (the old `$setOnInsert` boot code meant an existing document would never gain the new fields); only the newest legacy `ended: false` document becomes `Running`, since the old schema never enforced "at most one".
- `attach()` reconciles the database against the canvas the recording replayed **upwards only** — a canvas is grow-only, so the larger of the two is the one that saw the expansion. A canvas that came back smaller (lost or truncated recording) is regrown to the stored size and keyframed, never written back over.
- Discord: every game is mirrored as a **guild scheduled event** (`src/modules/game/discord.ts`), created/patched/cancelled with the bot token. The database is the source of truth and Discord is a mirror — every call logs and swallows its failure, and a game left with `discordEventId === null` is retried by the tick (bounded: games whose `startsAt` has already passed are skipped, since Discord always rejects those, and the rest give up after `maxEventAttempts`). Gated behind `DISCORD_GAME_EVENTS=true` so local dev doesn't post to the real server. Discord requires `scheduled_end_time` on external events, so open-ended games advertise `config.game.nominalDurationMs`. Two Discord rules the code has to respect: `scheduled_start_time` may not be PATCHed once the event leaves `SCHEDULED` (so `payload(game, times)` drops the time fields for a started game), and an `ACTIVE` event may only move to `COMPLETED` — never `CANCELLED`. Marking it `COMPLETED` is what records the real end time; Discord stamps that itself.
- Admin routes under `/game`: `POST /` (schedule), `PATCH /:id` (`:id` accepts `current`), `DELETE /:id` (cancel), `POST /expand`. Public: `GET /` and `GET /schedule`.

WebSocket protocol lives at `/socket` (`src/core/app/websocket.ts`) and is fully binary protobuf (`common.v1.Envelope`, generated into `src/proto/`, re-exported with friendlier names from `src/proto/index.ts`). Connection lifecycle (cheapest checks first):

1. **Origin check** — an `onRequest` hook (scoped to the `/socket` register block) rejects a missing or mismatched `Origin` header with a plain HTTP 403 _before_ the WS upgrade completes, so no socket/PoW cost is spent on obvious non-browser rejects. The only allowed origin is `config.frontend.origin`; a reject also records an IP-lockout violation.
2. **IP lockout / connection cap** — first thing in the route handler: a locked-out IP is closed with `SocketCloseCode.LOCKED_OUT` (no new violation recorded — retries must not extend an active lockout); then `acquireIpSlot` enforces `maxConnectionsPerIp` (close 1008, not a violation).
3. **Adaptive proof-of-work** — the server sends a JSON `{ challenge, difficulty }` immediately (`src/utils/pow.ts`). `difficulty` is computed per-connection by `pow.getDifficulty({ onlineCount, ipConnectionCount, recentLockouts })` — starts at `config.security.pow.baseDifficulty`, +1 for each load/abuse signal past its threshold, capped at `maxDifficulty`. Both per-IP signals describe the connecting address only, so one abuser cannot raise the price of connecting for everybody. `recentLockouts` is `ipLockout.lockoutTier(ip)` — lockouts that address has **served**, deliberately not its strike count: strikes are wiped when they arm a lockout, so by that measure an address that was locked out, waited it out and came straight back reads as spotless, which is exactly the address worth charging more. Each level is 16× the work and the client has `pow.TIMEOUT` (10s) to solve it, so a `maxDifficulty` above 5 excludes slow devices rather than bots.
4. Client's first message must be JSON `{ nonce }` solving the PoW (verified with `pow.check(challenge, nonce, difficulty)` — the issued difficulty is a parameter, not a constant) within `pow.TIMEOUT`, or the socket is closed. A **wrong** nonce is a violation; **running out of time is not** — the difficulty was the server's own choice, and counting a slow client's timeout feeds the signal that raises it further. An unsolved socket costs one connection slot, which `maxConnectionsPerIp` already bounds.
5. After that, all messages must be binary, size-bounded (8–256 bytes), rate-limited (`maxMessagesPerSecond`), and carry a `timestamp` within `config.security.websocket.maxPastDrift`/`maxFutureDrift` of server time — each failure closes the socket (1003/1007/1008) **and** records an IP-lockout violation.
6. **Session rotation** — once PoW is solved, a `rotationTimer` forces a reconnect after `rotation.intervalMs`, and a `messagesSinceConnect` counter forces one after `rotation.maxMessages` dispatched envelopes. Both close with `SocketCloseCode.SERVICE_RESTART` (a benign close the frontend reconnects on without surfacing an error — this is _not_ counted as a violation).
7. Valid envelopes are dispatched by `Envelope.client.op` through a `WebSocketOperation` map (`src/core/app/types.ts`) — currently `ping` (`@modules/root`) and `pixel` (`@modules/canvas/operations/pixel.op.ts`). Add new realtime operations by exporting a `{ payload, handler }` object and adding it to the `list` array in `websocket.ts`.

**Anti-bot defenses** are wired through one shared `EscalatingLockout<string>` (`ipLockout`, keyed by IP), which drives both the per-IP lockout and — via `lockoutTier` — that IP's proof-of-work difficulty. `EscalatingLockout` (`src/utils/cooldown.ts`, built on `Cooldown`) counts strikes in a **sliding** `violationWindowMs` (each strike ages out on its own schedule, so a long session cannot accumulate them); past `strikesBeforeLockout` it locks the IP for `baseDurationMs * multiplier ** tier` capped at `maxDurationMs` — escalating but never permanent (protects shared/NAT IPs). Two rules that keep an honest client from escalating itself, and which anything touching this must preserve: **violations recorded while the key is already locked out are ignored** (clients retry, and the frontend reconnects up to ten times — counting those turned a 5s lockout into the 30min cap without the client doing anything new), and **`tier` counts lockouts actually served, not raw strikes**, so each further lockout has to be earned from a fresh set of strikes. The **close-code contract** shared with the frontend lives in `@protocol` (`SocketCloseCode` in the `proto` submodule): server-initiated codes use the RFC range (`DUPLICATE_SESSION` 1000, `SERVICE_RESTART` 1012, `LOCKED_OUT` 1013), client-initiated codes use 4000–4999 (`CLIENT_ACK_TIMEOUT`, `CLIENT_POW_FAILED`) because browser JS may only `close()` with 1000 or 3000–4999. Generic spec codes (1003/1007/1008/1011) stay as bare literals and are deliberately not in the contract.

The `cloudflared`-only ingress assumption (no direct public listener) is what makes `getIpAddress()`'s trust of `cf-connecting-ip` — and therefore every IP-keyed defense above — sound. If a direct public listener is ever added, all of this needs revisiting.

Connected sockets are tracked in the module-level `clients` export (`clients.all: Set<WebSocket>`, `clients.auth: Map<bigint, WebSocket>` for one-socket-per-user, closing the previous connection with `SocketCloseCode.DUPLICATE_SESSION` on reconnect — the close handler only deletes the entry if the map still points at _that_ socket, since the kicked one's close event lands after the new one has already claimed the slot). `src/utils/broadcast.ts` fans a message out to `clients.all`. Errors thrown from an operation handler that are instances of `WebSocketError` (`src/core/errors/websocket/`) are caught and sent back to the originating socket as an error envelope; anything else is logged and swallowed (the socket is not closed).

Pixel placement (`pixel.op.ts`) is the reference implementation for a WebSocket operation: validates the session is still live (not just JWT-valid — checks the `sessions` collection so revoked sessions are rejected mid-connection), enforces per-user cooldown (`src/utils/cooldown.ts`, bypassed for `UserRole.Academy+`), bounds-checks the pixel ID against canvas dimensions, writes through `CanvasService.setPixel`, then unicasts a correlated ack to the sender (carrying the authoritative `cooldown.until`, set only on this correlated copy) and broadcasts an uncorrelated copy to everyone else. It also runs a **suspicious-timing heuristic** (`timingPenalty`, same file): server-side receipt time landing within `security.timing.jitterToleranceMs` of the exact cooldown boundary for `streakThreshold` placements in a row logs `pixel.suspicious_timing` (always) and, only when `PIXEL_TIMING_ENFORCE=true`, adds an escalating penalty to the cooldown. Any human-looking placement resets the streak instantly.

### Season stats, achievements, and moderator rollback (`src/modules/stats`, `src/modules/canvas/rollback.ts`)

Recordings are not only replayed on boot — they are the source for everything historical. `src/modules/canvas/reader.ts` is the shared streaming layer (`readRecording` for raw chunks with byte offsets, `readRecordingEvents` for normalised `header`/`resize`/`keyframe`/`delta` events); nobody should re-implement the chunk switch, the legacy size-on-header rule, or `pixelPlacedAt`'s offset arithmetic. `replay.ts` (canvas time travel) and `stats/aggregate.ts` both sit on it.

- **`StatsService`** runs on its own timer (`config.stats.pollMs`), _not_ inside `GameService.tick()` — a replay is seconds of CPU and the tick's re-entrancy flag would hold up season starts. It claims a finished season with the same conditional-update idiom `start()` uses, replays it into per-player rows, then re-derives lifetime totals. **Nothing is ever `$inc`-ed**: totals are summed from the season rows and achievements are OR'd from them, so a crash mid-run costs a retry rather than permanently double-counted numbers. A season with no readable recording is marked `statsError` and never retried.
- **Achievements** (`stats/achievements.ts`) are a `FlagsGenerator` bitfield stored as a decimal string on both `MongoUserSeasonStats.achievements` (season-scoped, decided where the game document is on hand) and `MongoUserStats.achievements` (lifetime, the OR of every season row plus the lifetime-only milestones). **The bit order is the persisted format — append only**, retire a flag by putting `null` in its slot; `achievements.test.ts` pins the list for exactly this reason. The API sends decoded _names_, never the bitfield, so the client cannot drift from the order. Placing awards need `MIN_RANKED_PLAYERS`, and every timing award is withheld unless the row's times came from the recording rather than being substituted from the season's bounds.
- **Rollback** (`POST /pixels/rollback`, Moderator+) reverts everything one player painted in the last N hours and can issue a ban in the same call (`issueBan`, shared with `POST /bans`). Two-stage by design — `apply: false` returns the count and nothing else. The mechanics worth knowing:

    - **`apply` is a required field, not an optional `dryRun` that defaults to false.** Fastify's AJV is configured to _strip_ unknown properties rather than reject them, so an opt-out flag misspelt by a caller would have silently been a live rollback; making the destructive direction the one you have to spell correctly turns that into a 400.
    - A ban issued from here **must be finite** (`until` required alongside `ban`, `RollbackBanDurationError` otherwise). A permanent ban is a decision worth its own screen — behind a checkbox on a destructive action it gets ticked along with everything else. `POST /bans` still allows one.
    - Targets come from the **live canvas** (`rollbackTargets` over `canvas.pixels`), because it is authoritative for the last unflushed seconds; the prior state comes from the **recording**, because a delta records what a pixel _became_ and there is no other route to what it was.
    - Only the ids being reverted are tracked during the replay, so memory scales with the offender's pixel count rather than the canvas.
    - A **resize keyframe before the cutoff resets the tracked state** (it carries the whole canvas at new addressing, so everything earlier is superseded); one _after_ the cutoff makes the rollback impossible — ids are `y * width + x`, the live and historical addressing disagree, and nothing on disk says which anchor was used. That case 409s (`RollbackAcrossExpansionError`).
    - Restored pixels are stamped with a **bound** (negative `placedAt`), never an exact time. `offsetFrom` drops bounds, so the delta this writes carries no `PixelData.offset` — an exact hours-old time would otherwise make molten render the revert back at the original paint time, un-drawing art mid-replay.
    - Writes happen inside one `canvas.exclusive()` so a `sync()` cannot split the revert across two deltas, and are broadcast as `Batch` envelopes (`BROADCAST_CHUNK` pixels each) rather than one envelope per pixel. `common.v1.Batch` exists for exactly this: scattered pixels that `Fill` cannot express.
    - Bounded by `config.moderation.rollback.maxHours` / `maxPixels`.

### Errors

Two parallel error hierarchies, both extending abstract base classes with `statusCode`/`message`/`data`:

- `src/core/errors/api/**` (`ApiError`) — thrown from HTTP route handlers, caught by the `errorHandler` plugin's `setErrorHandler`, serialized to `{ statusCode, code, message, details }` (code = class name minus `"Error"` suffix; 500s are masked to generic "Internal Server Error" outside `NODE_ENV=development`).
- `src/core/errors/websocket/**` (`WebSocketError`) — thrown from WebSocket operation handlers, caught inline in `websocket.ts` and mapped to a protobuf error envelope (`buildError`, which special-cases `cooldown`/`bounds` fields in `err.data`).

Errors are grouped by domain, one directory per domain with a single `index.ts` holding that domain's classes (`auth/`, `bans/`, `canvas/`, `entities/`, `game/`, `not-found/`, `rate-limit/`, `user/`, `validation/` under `api/`; `game/`, `pixel/`, `user/` under `websocket/`). Follow this pattern for new errors rather than throwing generic `Error`/`ApiError` subclasses inline.

### Path aliases (`tsconfig.json`)

`@core/*`, `@modules/*`, `@utils`, `@utils/*`, `@types`, `@proto`, `@protocol`, `@shared` — always use these instead of relative `../../` imports. `@proto` is the generated protobuf codec (`src/proto/`); `@protocol` is the `proto` submodule's hand-written shared contracts (currently just `SocketCloseCode`), consumed identically by the frontend.

### Config

All runtime config is centralized in `src/core/config.ts` as a single `config` object reading from `import.meta.env` (Bun's env access) — do not read `process.env` directly elsewhere except where Bun-specific globals are required (e.g. `NODE_ENV`/`LISTEN_PORT` checks in `src/core/index.ts`). New anti-bot knobs all follow the existing `import.meta.env.X ? parseInt(...) : default` idiom and are documented in `.env.example`: `security.pow.*` (`POW_*`), `security.websocket.lockout.*` (`WEBSOCKET_LOCKOUT_*`), `security.websocket.rotation.*` (`WEBSOCKET_ROTATION_*`), and `security.timing.*` (`PIXEL_TIMING_*`, note `enforcePenalty` defaults to `false` and is opt-in via `PIXEL_TIMING_ENFORCE=true`). `config.game.*` (`GAME_*`) now holds defaults applied to _newly created_ games rather than a singleton's seed values, and `config.discord.events.enabled` (`DISCORD_GAME_EVENTS`) gates the guild-scheduled-event mirror. `config.stats.*` (`STATS_*`) covers the aggregation job and the two read caches, and `config.moderation.rollback.*` (`ROLLBACK_*`) bounds a rollback's window and pixel count. All have sensible defaults, so a missing env var is never fatal for these. `POW_LOCKOUT_TIER_THRESHOLD` is the one with a floor rather than a range: every address that has never been locked out reports tier 0, so anything below 1 charges the surcharge to everybody — `POW_BASE_DIFFICULTY` by another name. The `websocket` plugin logs `pow.lockout_tier_threshold_unconditional` at boot when a deployment is set that way (`pow.tierThresholdIsUnconditional`); it warns rather than clamping, since silently reinterpreting a deployment's config is the worse surprise.
