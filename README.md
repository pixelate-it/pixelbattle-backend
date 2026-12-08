<div align="center">

[![CI](https://github.com/pixelate-it/pixelbattle-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/pixelate-it/pixelbattle-backend/actions/workflows/ci.yml)
![Bun](https://img.shields.io/badge/bun-1.4.2-black?logo=bun)
![Private](https://img.shields.io/badge/repo-private-lightgrey)

<h3>Backend for <a href="https://pixelbattle.fun">pixelbattle.fun</a></h3>

<p>Fastify on Bun. Postgres for the game, a hand-rolled binary format for the canvas.</p>

</div>

## What this is

A real-time collaborative pixel-art canvas ("r/place"-style). This is the server: HTTP + WebSocket API on [Fastify](https://fastify.dev)/[Bun](https://bun.sh), [Postgres](https://www.postgresql.org) (via [Kysely](https://kysely.dev)) for accounts, games and moderation, a protobuf-encoded binary WebSocket protocol for placing pixels, and [molten](https://github.com/pixelate-it/molten) — a custom append-only binary format — for recording and replaying the entire history of a season.

The counterpart is [`pixelbattle-frontend`](https://github.com/pixelate-it/pixelbattle-frontend), the Preact + Pixi.js client this API talks to.

## How the pieces fit

```
                          ┌────────────────────────┐
  browser ── HTTP ───────►│  Fastify   (port 8080)  │──── Postgres
                          │  auth · game · tags ·   │     (accounts, games,
                          │  stats · moderation     │      tags, bans, sessions)
                          └────────────────────────┘
                                       │
                                       │ app.canvas / app.publisher
                                       ▼
  browser ── WS ─────────► Bun.serve  (port 4080)          in-memory canvas
             proof-of-work ├─ handshake (Web Worker         (Uint8ClampedArray)
             then binary   │   solves it client-side)              │
             Envelope      ├─ pixel op → cooldown,                 │ every flush
             (protobuf)    │   bounds check, setPixel              ▼
                           └─ PlacementPublisher ──batch──►  RecordingService
                              (50ms tick, one send                 │
                               per client per tick)          appends Delta
                                                              chunks to a
                                                              .mltn file
```

The canvas itself is never in Postgres — it's a `Uint8ClampedArray` held in memory by `CanvasService`, rebuilt at boot by replaying (or resuming from a snapshot of) its own recording. Postgres holds everything *about* a season — who's playing, who's banned, what a tag looks like — not the pixels.

## A few things that make this more than a CRUD app

- **The canvas is an append-only log, not a table.** A `.mltn` recording is a sequence of length-prefixed protobuf chunks — `Header`, `Resize`, `Delta`, `Footer` — replayed start to finish to rebuild the live canvas, and replayed again (via `GET /pixels/history.png`) to render any past moment or render a season to video. See [molten's own README](https://github.com/pixelate-it/molten) for the wire format; `BENCHMARKS.md` here has the numbers that shaped it (a full-canvas keyframe used to cost 91% of a real season's file, until the canvas moved out of the recording into a snapshot beside it).
- **A pixel names a place, not a slot.** Coordinates are signed and fixed to the plane the season started on — a canvas expansion moves the *window* (`Resize.min_x/min_y`), never the pixels, so nothing needs re-addressing when the canvas grows.
- **Placement is gated by compute, not a CAPTCHA.** New WebSocket connections solve a proof-of-work challenge before the socket is usable at all. Difficulty rises with server load, with how many sockets the address already holds, and with how many lockouts it has served (`EscalatingLockout`, a sliding-window per-IP strike counter).
- **One broadcast, not one send per pixel.** Placements are batched every 50ms and fanned out with a single native `server.publish()` per tick instead of writing to every socket individually — 0.78µs/client against 11.5µs, the difference between staying responsive and the event loop stalling under load (`BENCHMARKS.md` §8–9).
- **A moderator rollback rewrites history, not just state.** Reverting a banned player's pixels also compacts their placements out of the recording itself — otherwise the heatmap, the season stats, and the timelapse video would all still show art that was supposedly undone.
- **Behavioral bot-detection that knows what it doesn't know.** Beyond protocol-level defenses (PoW, rate limits, IP lockouts), a Wald SPRT over online accumulators (colour entropy, same-colour run rate, reclaim timing) answers `suspicious` / `ordinary` / **`undecided`** — a real third answer, not a coin flip dressed as a verdict — and only ever surfaces a review list to a moderator.

## Getting started

Requires [Bun](https://bun.sh) (pinned to `1.4.2` by `flake.nix` if you use Nix) and a Postgres instance.

```bash
git clone --recurse-submodules git@github.com:pixelate-it/pixelbattle-backend.git
cd pixelbattle-backend
bun install

cp .env.example .env          # fill in a DATABASE url and a JWT keypair
docker compose --profile dev up postgres      # or point DATABASE at your own

bun run proto:generate        # compile proto/ + molten/ore/ → src/proto/
bun run migrate               # apply Postgres migrations
bun run dev                   # --watch, pretty logs
```

The API listens on `8080` (`LISTEN_PORT`), the WebSocket on its own port `4080` (`SOCKET_PORT`) — split so the realtime transport can be routed and scaled independently of the REST API. An empty database boots a bootstrap season automatically; nothing needs seeding by hand.

### Submodules

```bash
git submodule update --init --recursive
```

| Path | Repo | Carries |
|---|---|---|
| `proto/` | [`pixelbattle-protocol`](https://github.com/pixelate-it/pixelbattle-protocol) | The app's protobuf schema *and* the WebSocket close-code contract shared with the frontend (`@protocol`) |
| `shared/` | [`pixelbattle-shared`](https://github.com/pixelate-it/pixelbattle-shared) | TypeScript shared with the frontend — Snowflake ID generation, badge encoding |
| `molten/` | [`molten`](https://github.com/pixelate-it/molten) | The `.mltn` canvas-recording format (`molten.ore`) — schema compiled alongside the app's own proto |

### Scripts

| Command | What it does |
|---|---|
| `bun run dev` | Dev server, `--watch`, pretty logging |
| `bun run prod` | Production entrypoint (`src/core/index.ts`) |
| `bun run migrate` | Apply pending Postgres migrations |
| `bun run proto:generate` | Regenerate `src/proto/proto.js` (+ `.d.ts`) from `proto/`, `molten/ore/`, and the app's own `.proto` files |
| `bun run proto:generate:build` | The same without the `.d.ts` step (`pbts`) — what the Docker build uses |
| `bun run typecheck` | `tsc --noEmit` |
| `bun test` | Run the test suite |

### Migrations from a release image

Export `DATABASE` and use the same release tag you plan to deploy. Run migrations
before starting the new backend.

```bash
docker run --rm -e DATABASE ghcr.io/pixelate-it/pixelbattle-backend:TAG bun run migrate
```

### Local services (`docker-compose.yml`)

Postgres and Redis are `profile: dev` — opt-in, since production points `DATABASE`/`REDIS_URL` at external connections this file doesn't provision:

```bash
docker compose --profile dev up postgres redis
```

Redis is optional even locally — `REDIS_URL` unset just means IP lockouts live in memory only and don't survive a restart.

## Testing

```bash
bun test
```

Runs on Bun's built-in test runner. Coverage targets the pure-logic layer — cooldown/lockout math, proof-of-work difficulty, the canvas' coordinate/checksum arithmetic, the recording reader's replay and rollback paths, the game lifecycle state machine — over a real `bun:sqlite`-backed Kysely instance rather than a live Postgres, so the suite needs nothing running. On NixOS, run it as `nix develop -c bun test`: `sharp` needs the devshell's libstdc++, and without it half the files fail on import and silently never run. CI (`.github/workflows/ci.yml`) runs `proto:generate` → `typecheck` → `test` on every PR and push to `next`.

`BENCHMARKS.md` tracks measured canvas performance (season load time, per-pixel memory, PNG encode, expansion cost) and is worth checking before touching `CanvasService`'s data structures or `record.ts`'s write path.

## Deployment

`Dockerfile` + `docker-compose.yml`'s `pixelbattle` service build a production image; `.github/workflows/docker.yml` handles the actual publish. Production `DATABASE`/`REDIS_URL` are external connection strings the compose file does not provision — see the comments in `docker-compose.yml`. The backend permits exactly one CORS origin (`FRONTEND_URL`) and rejects a WebSocket upgrade from any other, so a frontend build must be pointed at the same origin that's configured here.

## Related repositories

- [`pixelbattle-frontend`](https://github.com/pixelate-it/pixelbattle-frontend) — the Preact + Pixi.js client
- [`pixelbattle-protocol`](https://github.com/pixelate-it/pixelbattle-protocol) — wire protocol and close-code contract shared by both sides
- [`pixelbattle-shared`](https://github.com/pixelate-it/pixelbattle-shared) — TypeScript shared between frontend and backend
- [`molten`](https://github.com/pixelate-it/molten) — the canvas recording format and its renderer
