import fp from "fastify-plugin";
import fastifyCookie from "@fastify/cookie";
import { throttle } from "es-toolkit";
import { Envelope } from "@proto";
import { clientKey, ipFromHeaders, metrics, pow } from "@utils";
import { broadcast, setFanout } from "./broadcast";
import { SocketCloseCode } from "@protocol";
import { config } from "@core/config";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ServerWebSocket } from "bun";

import { ping } from "@modules/root/operations";
import { cooldownUntil } from "@modules/canvas";
import { UserRole } from "@modules/users/entity";
import { pixel } from "@modules/canvas/operations";

import { clients, onlineCount } from "./clients";
import {
    acquireIpSlot,
    admitAttempt,
    attachLockoutStore,
    createSocketState,
    disposeLifecycleTimers,
    drainOperations,
    disposeSocketState,
    handleEnvelope,
    handleHandshake,
    ipLockout,
    openSocket,
    releaseIpSlot,
    violation,
    type SocketState,
} from "./lifecycle";
import { connectLockoutStore } from "./ip-lockout-store";
import { SOCKET_OPEN } from "./types";
import type {
    AuthPayload,
    WebSocketOperation,
    WebSocketOperationsMap,
} from "./types";

const list: WebSocketOperation[] = [ping, pixel];
const operations: WebSocketOperationsMap = new Map(
    list.map(({ payload, handler }) => [payload, handler]),
);

type Socket = ServerWebSocket<SocketState>;

/** The topic every connected socket is subscribed to. */
export const CANVAS_TOPIC = "canvas";

/**
 * What one `server.publish()` attempt counts toward the fanout metrics.
 *
 * Pulled out of the fanout closure so the guard - both counters agree on what
 * counts as "sent", not just `bytesSent` on its own - can be pinned by a test
 * without a live `Bun.serve` socket.
 *
 * `sent` is `server.publish()`'s own answer: the byte length actually written
 * on success, 0 if the frame was dropped, and negative if the write went to
 * backpressure. None of those reached a single subscriber, so neither counter
 * moves for them - counting `receivers` anyway used to make `framesSent` an
 * attempt counter while `bytesSent` stayed a delivery counter, and the two
 * silently disagreed exactly when an operator would reach for them to
 * diagnose a delivery problem.
 */
export function recordPublishMetrics(receivers: number, sent: number) {
    if (sent <= 0) return;

    metrics.ws.framesSent.inc(receivers);
    /* Multiplied out, because `publish()` answers with the message's own
     * length whatever the number of subscribers - measured: 100 bytes
     * reported for a 100-byte payload at one, two and three of them. Added as
     * it came back, this counter meant one copy per broadcast while
     * `framesSent` meant one per client, so the ratio between the two said
     * nothing, and the same metric changed units depending on which fanout
     * was installed (`socketFanout` counts a copy per client). */
    metrics.ws.bytesSent.inc(sent * receivers);
}

/**
 * How often every socket's outbound queue is measured.
 *
 * One walk over the connections, which is precisely the shape the fanout gave
 * up - so it runs on a clock of its own rather than on a frame, and costs one
 * cheap getter per client rather than anything scaling with placement volume.
 *
 * Short against the fastest observed fill: a client that has stopped reading
 * crossed the 64 KiB limit in two broadcast ticks (~100ms) in the trace that
 * motivated `peakBuffered` at all. A queue can still overflow and be closed
 * between two samples - that gap is real and not fully closeable without
 * measuring on every write, which would reintroduce the per-client loop the
 * topic-publish fanout exists to avoid (BENCHMARKS.md §8-9) - but a shorter
 * tick shrinks the window a lot for little cost, since this loop does no work
 * beyond the getter itself.
 */
const BUFFER_SAMPLE_MS = 200;

/**
 * How much of `maxBufferedBytes` a socket must have been seen holding for its
 * close to be reported as a drop for falling behind.
 *
 * Not the limit itself, and it cannot be: the server closes the socket the
 * instant the limit is crossed, so the last figure anything gets to observe is
 * one that is still under it. Half the budget is not a connection that is
 * coping - at ~20 bytes a frame it is some 25,000 frames behind - so it is the
 * honest bar for "dropped because it could not keep up", and it claims no
 * precision the measurement can't support.
 */
const backpressureWarnAt = config.security.websocket.maxBufferedBytes * 0.5;

/* fast-jwt's codes for a well-signed token used outside its validity window. */
const TIME_WINDOW_CODES = new Set(["FAST_JWT_EXPIRED", "FAST_JWT_INACTIVE"]);

function isTimeWindowError(err: unknown) {
    return TIME_WINDOW_CODES.has((err as { code?: string } | null)?.code ?? "");
}

/**
 * Resolves the player behind an upgrade request.
 *
 * This is `bindUser` by hand, and it has to be: the socket no longer arrives as
 * a Fastify request, so there is no request lifecycle to hang a hook on. The
 * crypto is not reimplemented though - `app.jwt.verify` is the same decorator
 * the HTTP side uses, and it is perfectly callable outside a request.
 *
 * Both halves stay nullable, and for the reason they always were: a connection
 * that opens with an expired cookie is unauthenticated for its whole life,
 * which is what `CLIENT_REAUTH` exists to let the client fix.
 */
async function resolveUser(
    app: FastifyInstance,
    cookieHeader: string | null,
    ip: string,
    address: string,
    log: FastifyBaseLogger,
) {
    if (!cookieHeader) return { user: null, auth: null };

    const token = fastifyCookie.parse(cookieHeader)["access_token"];
    if (!token) return { user: null, auth: null };

    let auth: AuthPayload;
    try {
        auth = app.jwt.verify<AuthPayload>(token);
    } catch (err) {
        /* A token that reaches verification and fails it - a forged or
         * tampered signature, as opposed to no cookie / no token at all - is
         * the one shape of "not signed in" that costs real work to produce
         * this far (a synchronous EC verify) while costing the caller
         * nothing to send, so unlike a missing cookie it is worth a strike:
         * this is what lets the connection cap and PoW pricing above
         * eventually reach an address that only ever sends garbage
         * signatures and would otherwise never trip the lockout that is
         * supposed to make repeating this expensive.
         *
         * Except a token that is merely out of its time window. That one was
         * signed by us and is held by an honest browser that reconnected
         * across the expiry - the exact case `CLIENT_REAUTH` exists for - and
         * the rule here is that nothing a player does not control is a
         * strike. It is simply not signed in, as `bindUser` treats it.
         *
         * A bad signature stays a strike only while nothing honest can carry
         * one. Two things would change that: a second environment sharing
         * this cookie's domain (its tokens fail here as a forgery does), and
         * rotating the JWT key (every live cookie fails until it expires). */
        if (!isTimeWindowError(err)) violation(ip, address, "jwt_invalid", log);
        return { user: null, auth: null };
    }

    // A well-signed token of another shape - see `bindUser`.
    if (!auth.sub || !auth.sid) return { user: null, auth: null };

    /* Deliberately outside the try above: a repository failure here is a
     * real infrastructure problem, not a forged token, and must not be
     * counted as one.
     *
     * The session is checked as `bindUser` checks it. Without it, an access
     * token outliving its session - a logout, the reaper, a stolen copy -
     * still connected as its player and took `clients.auth` from the real
     * one with `DUPLICATE_SESSION`, as often as it liked, until it expired.
     * `authorize()` refused its placements, but not the eviction. A ban is
     * deliberately not checked: the banned player's socket is how
     * `notifyBanChange` tells them the ban is over. */
    const id = BigInt(auth.sub);
    const [session, user] = await Promise.all([
        app.repository.sessions.findById(BigInt(auth.sid)),
        app.repository.users.findById(id),
    ]);
    if (!session || session.userId !== id) return { user: null, auth: null };

    return { user: user ?? null, auth };
}

/**
 * Warns at boot about a PoW config that silently defeats itself, sharing the
 * one shape both checks below need: log the fields that explain why, once,
 * under the given event name.
 */
function warnMisconfig(
    app: FastifyInstance,
    triggered: boolean,
    event: string,
    fields: Record<string, number>,
) {
    if (triggered) app.log.warn(fields, event);
    return triggered;
}

export const websocket = fp(
    async function websocket(app) {
        warnMisconfig(
            app,
            pow.tierThresholdIsUnconditional(
                config.security.pow.lockoutTierThreshold,
            ),
            "pow.lockout_tier_threshold_unconditional",
            { threshold: config.security.pow.lockoutTierThreshold },
        );

        /* The louder of the two, and the one that was missing: a difficulty of
         * zero (or, by the same effect, a misconfigured negative one) accepts
         * any nonce at all, so the handshake stops asking for anything and
         * every bot in front of it connects for free. Nothing about a running
         * server looks different, which is why it is said out loud here -
         * and in production it refuses to boot rather than run a socket
         * server whose door has no lock, the same way a missing DATABASE or
         * JWT key already fails fast instead of serving traffic in a state
         * nobody would choose on purpose. Dev/test stay a warning: a laptop
         * with PoW turned off on purpose is a normal thing to want locally. */
        const difficultyFree = pow.difficultyIsFree(
            config.security.pow.baseDifficulty,
            config.security.pow.maxDifficulty,
        );
        const difficultyFields = {
            base: config.security.pow.baseDifficulty,
            max: config.security.pow.maxDifficulty,
        };
        if (difficultyFree && config.isProd) {
            app.log.error(difficultyFields, "pow.difficulty_accepts_any_nonce");
            throw new Error(
                "Refusing to start: POW_BASE_DIFFICULTY/POW_MAX_DIFFICULTY " +
                    "leave the proof-of-work handshake accepting any nonce.",
            );
        }
        warnMisconfig(
            app,
            difficultyFree,
            "pow.difficulty_accepts_any_nonce",
            difficultyFields,
        );

        /* Optional and best-effort, unlike the two boot checks above: those
         * guard a handshake that would otherwise accept anyone for free,
         * where a missing or unreachable Redis just means lockouts behave
         * exactly as they always have (in-memory only) - not a reason to
         * refuse to serve traffic. Awaited before `Bun.serve` below so a
         * restart during an active incident restores every address still
         * serving a sentence before the listener starts admitting anyone,
         * rather than racing the first few connections against the load. */
        const lockoutUrl = config.security.websocket.lockout.redisUrl;
        if (lockoutUrl) {
            const store = await connectLockoutStore(
                lockoutUrl,
                ipLockout,
                app.log,
            );
            attachLockoutStore(store);
            if (store) app.addHook("onClose", () => store.close());
        }

        const server = Bun.serve<SocketState, never>({
            port: config.socketPort,

            async fetch(request, server) {
                const url = new URL(request.url);
                if (url.pathname !== "/socket")
                    return new Response(null, { status: 404 });

                const address = ipFromHeaders(
                    request.headers,
                    server.requestIP(request)?.address ?? "unknown",
                );
                /* What every defence below counts by - an IPv6 address is one
                 * of a whole routed prefix, so it is the prefix that gets the
                 * slot, the lockout and the price. See `clientKey`. */
                const ip = clientKey(address);

                const origin = request.headers.get("origin");
                if (origin !== config.frontend.origin) {
                    /* A *missing* Origin is a script: every browser sends one
                     * on an upgrade, so that one still costs a strike. A
                     * *mismatched* one is a real browser pointed at the wrong
                     * host - a preview deploy, a stale bookmark, www vs apex -
                     * and striking it was a trap: the upgrade is refused at
                     * HTTP, so the browser reports only close code 1006 and the
                     * frontend retries it like any other dropped connection,
                     * walking the address up the escalation curve to the
                     * half-hour cap over a URL the player cannot see is wrong.
                     * The 403 alone already costs the caller everything the
                     * strike was buying. */
                    if (!origin)
                        violation(ip, address, "origin_missing", app.log);
                    else
                        app.log.warn(
                            { ip, address, origin },
                            "ws.origin_mismatch",
                        );

                    return new Response(null, { status: 403 });
                }

                /* Before anything that costs: a locked-out address is still
                 * upgraded (it needs the close code), and a signed-in one pays
                 * for a JWT verify below, so the rate at which an address may
                 * try at all is the first thing to bound. Refused at HTTP, so
                 * the browser sees a bare 1006 and retries on its own backoff:
                 * an upgrade per refused attempt is exactly what this bounds,
                 * unlike the slot cap below, which is answered with a close. */
                if (!admitAttempt(ip)) {
                    metrics.ws.connectRefused.inc();

                    return new Response(null, {
                        status: 429,
                        headers: { "retry-after": "10" },
                    });
                }

                /* Nothing is resolved for an address that is already locked
                 * out. The refusal itself still belongs to `open`, because it
                 * has to be a close code - the remaining milliseconds ride in
                 * the reason so the client comes back exactly when they run
                 * out, where an HTTP 403 would reach the browser as a bare
                 * 1006 and be retried on the blind backoff.
                 *
                 * For everyone else, the connection-cap slot is reserved
                 * *here*, before `resolveUser` runs - not in `open()`, after
                 * the fact. Verifying an ES256 token and reading a player out
                 * of the repository is real, synchronous CPU work, and this
                 * listener has no rate limit of its own (the global one is
                 * Fastify's, on the HTTP port): without a cheap gate ahead of
                 * it, that cost is bought by precisely the caller who should
                 * not be able to buy any, unbounded by anything the escalating
                 * lockout can see (a forged signature that never reaches a
                 * violation can never arm it). `acquireIpSlot` is a plain
                 * in-memory counter check - the one thing worth spending
                 * before the JWT verify, not after it.
                 *
                 * A lockout expiring between this test and `open()`'s own
                 * leaves a signed-in player on an anonymous socket, since
                 * identity is fixed at the upgrade and cannot be filled in
                 * afterwards. The window is not "microseconds" - `open()`
                 * only runs once the WebSocket upgrade handshake completes, a
                 * real round trip on the wire, not a synchronous continuation
                 * of this check - but it lands on the path that already
                 * exists for exactly this state: the first placement is
                 * refused as unauthenticated (the cookie was valid all
                 * along, so the client's own refresh succeeds at once), the
                 * client refreshes its token and comes back on
                 * CLIENT_REAUTH. One wasted click, bounded, on a lockout
                 * expiry raced against a handshake - rarer than the cookie
                 * expiry that path was written for, and no slower to recover
                 * from. */
                const lockedOut = ipLockout.isLockedOut(ip);
                let slotHeld = false;
                let user = null;
                let auth = null;

                /* Over the cap, the address still gets its upgrade - with no
                 * slot and no `resolveUser`, so it costs nothing a JWT verify
                 * would - and `open()` closes it with TRY_AGAIN. Answered as
                 * an HTTP 503 it reached the browser as a bare 1006, which
                 * the client retries on its generic, unjittered backoff and
                 * gives up on after ten tries with "no connection" - for a
                 * full NAT, a refusal that is not the player's doing at all. */
                const capped = !lockedOut && !acquireIpSlot(ip);

                if (!lockedOut && !capped) {
                    slotHeld = true;
                    try {
                        ({ user, auth } = await resolveUser(
                            app,
                            request.headers.get("cookie"),
                            ip,
                            address,
                            app.log,
                        ));
                    } catch (err) {
                        // resolveUser's repository lookup is deliberately left
                        // outside its own JWT-verify try/catch - a DB fault is
                        // real infrastructure trouble, not a violation. But the
                        // slot reserved above still has to come back, or a
                        // transient repository blip permanently eats one of
                        // this IP's connection slots.
                        releaseIpSlot(ip);
                        app.log.error({ err, ip }, "ws.resolve_user_failed");
                        return new Response(null, { status: 500 });
                    }
                }

                const state = createSocketState({
                    app,
                    user,
                    auth,
                    ip,
                    address,
                    log: app.log,
                });
                state.slotHeld = slotHeld;
                state.capped = capped;

                if (server.upgrade(request, { data: state })) return undefined;

                // The upgrade itself was refused - nobody's `open()`/`close()`
                // will ever run for this attempt, so the slot reserved above
                // has to be given back right here instead.
                if (slotHeld) releaseIpSlot(ip);

                return new Response(null, { status: 400 });
            },

            websocket: {
                maxPayloadLength: 512,
                // Compression on 20-byte frames is CPU spent to save nothing.
                perMessageDeflate: false,
                /* The client pings every 5 seconds, so this is two dozen missed
                 * pings before a socket is reaped. `ws` had no idle timeout at
                 * all, and a connection whose owner walked into a tunnel sat
                 * there until TCP noticed. */
                idleTimeout: 120,
                /* What the fanout used to check by hand on every frame,
                 * enforced by the server itself at the moment of the write. */
                backpressureLimit: config.security.websocket.maxBufferedBytes,
                closeOnBackpressureLimit: true,

                open(ws: Socket) {
                    const state = ws.data;
                    const ip = state.connection.ip;

                    /* Not a strike: a full house behind one NAT is nobody's
                     * doing. See `capped` in `fetch()`. */
                    if (state.capped) {
                        ws.close(
                            SocketCloseCode.TRY_AGAIN,
                            "too many connections",
                        );
                        return;
                    }

                    /* Checked here rather than only before the upgrade because
                     * the refusal has to be a *close code*: the lockout's
                     * remaining milliseconds ride in the close reason so the
                     * client can come back exactly when it expires, and an
                     * HTTP 403 would reach the browser as a bare 1006. Covers
                     * both an address still locked out from `fetch()`'s own
                     * check and one that armed a lockout in the window since. */
                    if (ipLockout.isLockedOut(ip)) {
                        // Held only when `fetch()` found this address not
                        // locked out and reserved a slot before resolving it -
                        // give it back rather than leak it into a close nobody
                        // will ever release otherwise.
                        if (state.slotHeld) releaseIpSlot(ip);
                        state.slotHeld = false;

                        ws.close(
                            SocketCloseCode.LOCKED_OUT,
                            String(ipLockout.remainingLockoutMs(ip)),
                        );
                        return;
                    }

                    /* The common case already holds its slot: `fetch()`
                     * reserved it before paying for `resolveUser`. This only
                     * runs for the address that was locked out *at fetch
                     * time* and cleared before the handshake finished - see
                     * the long comment in `fetch()` - so it still needs its
                     * own connection-cap check, exactly what `admit()` used
                     * to do unconditionally for every socket. */
                    if (!state.slotHeld) {
                        if (!acquireIpSlot(ip)) {
                            ws.close(
                                SocketCloseCode.TRY_AGAIN,
                                "too many connections",
                            );
                            return;
                        }
                        state.slotHeld = true;
                    }

                    // openSocket computes state.difficulty itself, priced
                    // against the slot reserved above - see its doc comment.
                    openSocket(ws, state);
                },

                message(ws: Socket, message) {
                    const state = ws.data;
                    const binary = typeof message !== "string";
                    const bytes = binary
                        ? new Uint8Array(message)
                        : new TextEncoder().encode(message);

                    if (!state.solved) {
                        if (!handleHandshake(ws, state, bytes)) return;
                        register(ws, state);
                        return;
                    }

                    handleEnvelope(ws, state, operations, bytes, binary);
                },

                close(ws: Socket, code, reason) {
                    const state = ws.data;
                    const { ip, user } = state.connection;

                    /* Backpressure is the server's own doing
                     * (`closeOnBackpressureLimit` above), so it arrives here as
                     * a close nobody asked for. Counted and logged rather than
                     * left silent: a player dropped for a slow link deserves an
                     * entry that says so, and it is *not* a violation - being on
                     * a bad connection is not something they control.
                     *
                     * Read off the sampler rather than from the socket. This
                     * used to ask `ws.getBufferedAmount()` right here, which
                     * looks like the obvious place and is the one place the
                     * figure is already gone: measured against a client that
                     * completed the handshake and then read nothing, the queue
                     * went 0 -> 590 -> 66136 over two writes, the server closed
                     * the socket for crossing its 65536 limit, and the number
                     * this handler saw was 0. The condition could not be met,
                     * so the log line and the counter were both dead. Calling
                     * it here again would read the same zero for the same
                     * reason, so `state.peakBuffered` - the sampler's last
                     * reading for this socket, not an all-time high - is the
                     * only figure worth asking. */
                    const buffered = state.peakBuffered;
                    if (buffered >= backpressureWarnAt) {
                        metrics.ws.backpressureDrops.inc();
                        app.log.warn(
                            { ip, bufferedAmount: buffered, code, reason },
                            "ws.backpressure_drop",
                        );
                    }

                    clients.all.delete(ws);
                    // Only if the map still points at *this* socket: a
                    // duplicate-session kick closes the old socket after the
                    // new one has already claimed the slot, and an
                    // unconditional delete here would drop the live
                    // connection's entry on the kicked one's way out.
                    if (user && clients.auth.get(user.id) === ws)
                        clients.auth.delete(user.id);

                    if (state.slotHeld) releaseIpSlot(ip);

                    broadcastOnline();
                    disposeSocketState(state);
                },
            },
        });

        app.log.info({ port: config.socketPort }, "ws.listening");

        setFanout({
            /* One frame, framed once, fanned out in native code. The loop this
             * replaces cost ~11.5 µs per client per frame and was the ceiling
             * everything else ran into - BENCHMARKS.md §8 and §9. */
            publish(frame) {
                const startedAt = performance.now();
                const receivers = clients.all.size;
                const sent = server.publish(CANVAS_TOPIC, frame);

                recordPublishMetrics(receivers, sent);
                metrics.ws.fanoutSeconds.observe(
                    (performance.now() - startedAt) / 1000,
                );
            },
        });

        metrics.ws.clients.bind(() => clients.all.size);
        metrics.ws.authenticated.bind(() => clients.auth.size);

        /* The one walk over every socket. It is a call each and no writes, and
         * it happens on its own clock rather than per frame - which is the
         * whole reason the fanout is a topic publish and not a loop.
         *
         * On its own clock rather than per metrics scrape, which is where it
         * used to live, because two things need it and only one of them is a
         * scrape. A queue that is filling does so over seconds and the socket
         * is closed the moment it crosses the limit, so a figure sampled every
         * fifteen seconds reports zero almost always and is gone by the time
         * the close handler wants it. */
        let bufferedMax = 0;
        const sampler = setInterval(() => {
            let most = 0;

            for (const client of clients.all) {
                const socket = client as Socket;
                const buffered = socket.getBufferedAmount();

                if (buffered > most) most = buffered;

                /* Overwritten, not ratcheted: `peakBuffered` is "as of the
                 * last tick", not an all-time high. Ratcheting would leave one
                 * transient spike inflating this socket's figure for every
                 * tick afterwards, including the one a completely unrelated
                 * close reads at the end of a long, otherwise healthy
                 * connection - see the doc comment on `SocketState.peakBuffered`. */
                socket.data.peakBuffered = buffered;
            }

            // The process-wide gauge (`ws_buffered_bytes_max`, below) and the
            // per-socket figure above are both "as of the last tick" and nothing
            // more - neither is, or should become, an all-time maximum. Do not
            // derive one from the other; they answer different questions ("how
            // backed up is the worst client right now" vs. "how backed up was
            // *this* client a moment ago") and conflating them reintroduces the
            // same staleness bug on whichever one loses its own sampling.
            bufferedMax = most;
        }, BUFFER_SAMPLE_MS);

        metrics.ws.bufferedMax.bind(() => bufferedMax);

        app.addHook("onClose", async () => {
            clearInterval(sampler);

            /* The anti-abuse state's own timers, armed at import time rather
             * than here - this hook used to dispose only the sampler it created
             * itself, and left four behind. See `disposeLifecycleTimers`. */
            disposeLifecycleTimers();

            server.stop(true);

            /* Bounded well inside the shutdown budget: an operation is one
             * database round trip, and `SHUTDOWN_TIMEOUT_MS` still has the
             * canvas' final sync to pay for after this. */
            await drainOperations(1_000);
        });
    },
    { name: "websocket", dependencies: [] },
);

/**
 * Puts a solved connection on the books, kicking whatever the same player had
 * open before it.
 */
function register(socket: Socket, state: SocketState) {
    socket.subscribe(CANVAS_TOPIC);
    clients.all.add(socket);

    /* A full GameState only goes out to everybody when something about it
     * changes (GameService.broadcastState(), throttled per ModeService's own
     * pushState()) - which is right for a broadcast, but leaves a socket that
     * connects (or reconnects) *between* two such changes with nothing but
     * whatever GET /game handed it at page load. That REST snapshot has no
     * live mode figures at all (see useModesStore's own `scheduled` - just
     * the season's config, not a mode's running state), so a season whose
     * mode last changed minutes ago showed no progress to a client that
     * joined or reconnected since - not "stale", just never sent anything to
     * begin with. Sent here, once, so a fresh connection is never waiting on
     * someone else's pixel to learn where things stand. */
    socket.send(
        Envelope.encode({
            id: state.tid.nextId,
            timestamp: Date.now(),
            server: { state: state.connection.app.games.state() },
        }).finish(),
    );

    const user = state.connection.user;

    if (user) {
        const existing = clients.auth.get(user.id);
        if (existing && existing.readyState === SOCKET_OPEN)
            existing.close(SocketCloseCode.DUPLICATE_SESSION);

        clients.auth.set(user.id, socket);

        /* A reload empties the client's countdown - it is held in memory - so
         * without this the only way it learns it still owes a wait is by
         * placing a pixel and being refused. One wasted click after every
         * refresh. Sent only when something is actually owed: absent means
         * "nothing", not "unknown".
         *
         * `timestamp` rides along for the same reason the ack's does: the
         * deadline is in our clock, and the client re-anchors it against ours
         * rather than trusting the two to agree. */
        /* Not for staff, who owe nothing: a deadline left over from before a
         * promotion would otherwise put a countdown on screen right after the
         * reconnect the promotion forces. */
        const until =
            user.role >= UserRole.Academy ? undefined : cooldownUntil(user.id);
        if (until !== undefined)
            socket.send(
                Envelope.encode({
                    id: state.tid.nextId,
                    timestamp: Date.now(),
                    server: { user: { cooldownUntil: until } },
                }).finish(),
            );
    }

    broadcastOnline();
}

/**
 * Shortest gap between two online-count broadcasts.
 *
 * The figure is a number in the header, so a second of lag in it is not
 * something anyone can see - and what it buys is a bound on the one message
 * here that is sent to *everybody*.
 */
const ONLINE_BROADCAST_MS = 1000;

/* The last figure actually sent, so a connect or disconnect that does not move
 * it - every anonymous socket, and the second tab of a signed-in player - stays
 * off the wire instead of waking every client to tell it nothing changed. */
let lastBroadcastOnline: number | null = null;

/**
 * Publishes the online count, at most once per `ONLINE_BROADCAST_MS`.
 *
 * Every other message this server sends goes to one socket. This one goes to
 * all of them, and a burst of changes costs one fan-out per change - the shape
 * that hurts precisely when there are most people to hurt. The realistic burst
 * is not an attack but a season starting, a deploy, or a network blip
 * reconnecting a stadium at once.
 *
 * Leading and trailing, which is es-toolkit's default: the first change on a
 * quiet server still lands immediately, and the value the churn settles on is
 * always the one clients are left holding.
 *
 * The de-duplication above runs *inside* the throttle rather than in front of
 * it, so the trailing call reads the count as it is when it fires and stays
 * silent if the burst came back to where it started.
 */
const broadcastOnline = throttle(() => {
    const online = onlineCount();
    if (online === lastBroadcastOnline) return;

    lastBroadcastOnline = online;

    broadcast(
        Envelope.encode({
            id: 0,
            timestamp: Date.now(),
            server: { state: { online } },
        }).finish(),
    );
}, ONLINE_BROADCAST_MS);
