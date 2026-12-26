<div align="center">

[![CI](https://github.com/pixelate-it/pixelbattle-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/pixelate-it/pixelbattle-backend/actions/workflows/ci.yml)
![Bun](https://img.shields.io/badge/bun-1.5-black?logo=bun)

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
- **Optional moderation.** An operator can add a trusted server module. The standard deployment includes the game, protocol checks, rate limits, PoW, bans, rollback and statistics.

## Getting started

Docker and CI use Bun 1.5. Local development also requires PostgreSQL 18 and OpenSSL. On NixOS enter `nix develop` first so sharp can load libstdc++. The devshell takes its Bun version from the pinned nixpkgs snapshot. Release source bundles already include the dependencies under `proto/`, `shared/` and `molten/ore/`. In a development checkout with a .gitmodules file, initialize its submodules before building.

1. Generate a unique key pair on a fresh installation only. Keep both existing key files and your .env when upgrading.

```bash
umask 077
cp -n .env.example .env
if [ ! -e ec-private.pem ] && [ ! -e ec-public.pem ]; then
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out ec-private.pem
    openssl pkey -in ec-private.pem -pubout -out ec-public.pem
fi
bun install --frozen-lockfile
bun run proto:generate
```

2. Use your own empty database in `DATABASE` or start the development database below. Its credentials are for loopback development only.

```bash
docker compose --profile dev up -d --wait postgres
bun run migrate
bun run dev
```

3. Start the frontend at `http://localhost:9001`. The API listens on port 8080 and the WebSocket on port 4080. Use the same hostname across all three URLs. Check `GET /features`, `GET /game` and `GET /pixels.png`. A new database starts one season automatically.
4. With blank OAuth fields anyone can watch. To place pixels register your own OAuth app, set its client ID and secret together and restart. For GitHub use `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and the callback `http://localhost:8080/auth/login/github/callback`. For another provider replace the provider segment with `google`, `twitch` or `discord`. Discord login requires only `DISCORD_BOT_ID` and `DISCORD_BOT_SECRET`. Set both `DISCORD_GUILD_ID` and `DISCORD_BOT_TOKEN` to request `guilds.join` and add players to the guild after login. Scheduled events also require `DISCORD_GAME_EVENTS=true` and Manage Events permission. Check the matching `auth.*` name in `/features`. Login redirects to the configured frontend.
5. For the first administrator, sign in once, verify the account ID and its external identity locally and stop the backend. Run the following in psql as the database owner. Confirm the returned account before restarting. An existing admin can manage subsequent roles in the UI.

```sql
\prompt 'Verified local user ID: ' player_id
BEGIN;
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
UPDATE users SET role = 6
WHERE id = :'player_id'::bigint AND role = 0 AND banned IS NULL
  AND NOT EXISTS (SELECT 1 FROM users WHERE role = 6)
RETURNING id, username;
COMMIT;
```

### Working with sibling checkouts

Each application runs on its own with its usual `.env`. To change addresses for all three together, copy `workspace.env.example` to `workspace.env` in the backend, edit the host and ports, then run `source ../pixelbattle-backend/workspace.env` in each Bash terminal before starting the backend, frontend or bot. This optional file only exports public settings. Keep secrets in the individual applications. Restart Vite or rebuild the frontend after changing addresses.

The frontend uses `FRONTEND_PORT` for dev and preview. The API and bot share `BACKEND_URL`, which the template also exports as `VITE_BACKEND`. Set `VITE_SOCKET` to the public WebSocket origin using HTTP(S). Behind a proxy, set all three public origins explicitly. Local listener ports can differ.

### Components

- `proto/` pins pixelbattle-protocol. It supplies protobuf schemas and the shared WebSocket close codes imported as `@protocol`.
- `src/proto/index.ts` exports the generated bindings as `@proto`. Only the generator writes `src/proto/generated/`.
- `shared/` supplies TypeScript types and helpers for both applications.
- `molten/ore/` supplies the recording schemas.

For a protocol change, edit the standalone `pixelbattle-protocol` checkout once. Pin the reviewed commit in both applications. Run `bun run proto:check` from the backend to compare the two pins and submodule checkouts, then regenerate with `bun run proto:generate` here and `pnpm proto:generate` in the frontend. The check accepts an alternate frontend directory as its first argument.

### Optional server module

For a Git checkout use `git submodule update --init --recursive`. The optional
`anticheat/` submodule has `update = none`. A recursive clone skips it even
when credentials are available. Standalone servers use `ANTICHEAT_MODE=off`.
The published image and public CI use only the three required components.

For a trusted deployment with private repository access, run the following
after checking out each reviewed backend revision, including rollbacks.

```sh
set -e
git submodule update --init --checkout -- anticheat
test "$(git -C anticheat rev-parse HEAD)" = "$(git rev-parse HEAD:anticheat)"
test -z "$(git -C anticheat status --porcelain)"
```

Stop on any error. Use `ANTICHEAT_MODE=required` for direct launches.
The private Compose override selects this mode and mounts the pinned source
read-only at `/app/anticheat/src`. Run Compose from the backend root with
`-f docker-compose.yml -f anticheat/compose.yaml`. See the submodule README
for the private test and deployment steps. Keep private credentials out of
pull request jobs. Standalone source archives omit the optional module.

### Scripts

| Command | What it does |
|---|---|
| `bun run dev` | Dev server, `--watch`, pretty logging |
| `bun run prod` | Production entrypoint (`src/core/index.ts`) |
| `bun run migrate` | Apply pending Postgres migrations |
| `bun run proto:generate` | Regenerate `src/proto/generated/proto.js` (+ `.d.ts`) from `proto/`, `molten/ore/`, and the app's own `.proto` files |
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

Bun runs the game, recording, protocol and moderation tests. Repository tests use in-memory SQLite. A schema test also runs when the configured Postgres instance is reachable. Use a disposable database and apply its migrations first. On NixOS run the suite with `nix develop -c bun test` to provide libstdc++ for sharp. CI generates the protocol, checks types and runs the suite.

`BENCHMARKS.md` tracks measured canvas performance (season load time, per-pixel memory, PNG encode, expansion cost) and is worth checking before touching `CanvasService`'s data structures or `record.ts`'s write path.

## Deployment

- Use `NODE_ENV=production` and explicitly set `ANTICHEAT_MODE=off` for standalone operation. This needs no extra checkout. The staff review endpoint is absent. Authorization, placement cooldowns, proof of work, rate limits, bans, rollback and statistics still run. An unknown mode stops startup. Only development and tests accept a missing mode. `required` also stops startup if the operator's extension cannot load or has an incompatible API. Keep source and settings for that extension outside the build context.
- Set `FRONTEND_URL` to the exact HTTPS origin serving the application. Set `BACKEND_URL` to the public API origin. Forward WebSocket upgrades for `/socket` to the socket listener. Keep the two listeners private behind ingress. For an API and socket on one hostname, leave `COOKIE_DOMAIN=` blank. On trusted sibling hosts set their shared parent explicitly, for example `.game.example.org`. Omitting the variable preserves the legacy last-two-label default on subdomains. The cookie domain must also match when clearing existing sessions.
- Direct connections use the peer address. Set `TRUST_CLOUDFLARE=true` only if a trusted tunnel is the sole ingress to **both** ports and replaces the connecting IP header. Behind an ordinary proxy without separate client attribution, limits apply to its address.
- Keep one writer per game. Back up PostgreSQL and the corresponding recordings together. Persist avatars too. Configure a unique worker ID and private database credentials. Redis is optional. Leave Discord, metrics and Redis settings empty when unused.
- For the Compose application set `DATABASE` in .env to a PostgreSQL host reachable **from the container**. Use `host.docker.internal` for a host service or `postgres` for the development profile on the same network. Set `REDIS_URL` only when available. Run `docker compose build pixelbattle`, then `docker compose run --rm --no-deps pixelbattle bun run migrate` before `docker compose up -d pixelbattle`. Provide the key files in this directory. The loopback ports follow `LISTEN_PORT` and `SOCKET_PORT` and default to 8080 and 4080. Terminate TLS at ingress.
- **Upgrade existing Compose installations before recreating the container.** Copy the previous container's recording and avatar data to the corresponding host directories, verify file ownership and the backup, and migrate any hard-coded database, Redis and worker settings to .env. An empty bind mount hides the old container data.

## Related repositories

- [`pixelbattle-frontend`](https://github.com/pixelate-it/pixelbattle-frontend) — the Preact + Pixi.js client
- [`pixelbattle-protocol`](https://github.com/pixelate-it/pixelbattle-protocol) — wire protocol and close-code contract shared by both sides
- [`pixelbattle-shared`](https://github.com/pixelate-it/pixelbattle-shared) — TypeScript shared between frontend and backend
- [`molten`](https://github.com/pixelate-it/molten) — the canvas recording format and its renderer

## License

The backend source code is available under the [Mozilla Public License 2.0](LICENSE).
This includes the public interface for optional server modules. The separately
distributed private module has its own terms.

The [protocol](proto/LICENSE) and [shared utilities](shared/LICENSE) use MIT.
The [recording schemas](molten/LICENSE) use MPL-2.0. Third-party components
retain their respective licenses.
