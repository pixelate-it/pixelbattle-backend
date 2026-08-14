import fp from "fastify-plugin";
import fastifyWebsocket, { type WebSocket } from "@fastify/websocket";
import type { FastifyBaseLogger } from "fastify";
import { throttle } from "es-toolkit";
import { WebSocketError } from "@core/errors";
import { bindUser } from "@core/hooks";
import { Envelope, ErrorCode } from "@proto";
import {
    backpressureDrops,
    broadcast,
    getIpAddress,
    metrics,
    pow,
    TemporaryId,
    webhook,
} from "@utils";
import { EscalatingLockout } from "@utils/cooldown";
import { SocketCloseCode } from "@protocol";
import type { WebSocketOperation, WebSocketOperationsMap } from "./types";

import { ping } from "@modules/root";
import { cooldownUntil, pixel } from "@modules/canvas";
import { config } from "@core/config";

const isValidPacket = (length: number) => length >= 8 && length <= 256;
const list: WebSocketOperation[] = [ping, pixel];
const operations: WebSocketOperationsMap = new Map(
    list.map(({ payload, handler }) => [payload, handler]),
);

const connectionsByIp = new Map<string, number>();

const ipLockout = new EscalatingLockout<string>(
    config.security.websocket.lockout,
);

/* Why a strike was recorded. Carried into the log line and the webhook because
 * a lockout is reported by the player it hit ("I just opened the site and got
 * blocked"), and without this the server cannot say which rule fired - the
 * lockout is the only thing that leaves a trace, three strikes after the fact. */
export type ViolationReason =
    | "origin_missing"
    | "pow_nonce"
    | "pow_malformed"
    | "non_binary"
    | "packet_size"
    | "rate_limit"
    | "missing_timestamp"
    | "payload_shape"
    | "unknown_operation"
    | "decode_failed";

// Records a violation and, only when it actually arms or escalates a lockout,
// fires the (optional) security webhook. Fire-and-forget with a swallowed
// catch so a webhook hiccup never touches the socket path.
function violation(
    ip: string,
    reason: ViolationReason,
    log: FastifyBaseLogger,
) {
    const transition = ipLockout.recordViolation(ip);

    /* Safe to label: ViolationReason is a closed union, so this cannot grow
     * with traffic the way a label carrying an address would. */
    metrics.ws.violations.inc(reason);

    log.warn(
        {
            ip,
            reason,
            strikes: ipLockout.activeViolationCount(ip),
            lockedOut: transition !== null,
        },
        "ws.violation",
    );

    if (transition)
        webhook.security
            .lockout({
                ip,
                reason,
                tier: transition.tier,
                durationMs: transition.durationMs,
            })
            .catch(() => {});
}

/**
 * Tracks how far one connection's clock sits from ours, and returns the offset
 * to carry into the next envelope.
 *
 * This used to be an enforcement rule: an envelope stamped outside
 * `maxPastDrift`/`maxFutureDrift` of server time closed the socket **and** cost
 * the address a strike. That made the player's wall clock a protocol
 * requirement, which is not something a player has any control over - a Windows
 * desktop resyncs about once a week and is routinely seconds fast, and every
 * frame it sends in that state is a strike. Three of them - a reload, a tab
 * switch, an "online" event - and the whole address is locked out of the game
 * for escalating minutes, having done nothing. A network stall gets there the
 * same way from the other side: frames already queued in the send buffer land
 * with timestamps as old as the stall.
 *
 * Nothing on the server reads this timestamp - it feeds no cooldown, no
 * ordering, no persistence - so the only thing enforcement bought was the
 * replay of a frame inside a live socket, which the per-user cooldown already
 * bounds. It is telemetry now: the skew is logged (once per connection, plus
 * any later jump) so a desynced population stays visible, and the offset is
 * re-based on each jump so a clock that steps mid-session doesn't spam.
 */
function observeClock({
    clientTimestamp,
    previousOffset,
    ip,
    log,
}: {
    clientTimestamp: number;
    previousOffset: number | null;
    ip: string;
    log: FastifyBaseLogger;
}): number {
    const { maxPastDrift, maxFutureDrift } = config.security.websocket;
    const offset = clientTimestamp - Date.now();

    // First envelope: this is the connection's baseline, whatever it is.
    if (previousOffset === null) {
        if (offset > maxFutureDrift || offset < -maxPastDrift)
            log.info({ ip, offsetMs: offset }, "ws.clock_skew");

        return offset;
    }

    if (
        offset > previousOffset + maxFutureDrift ||
        offset < previousOffset - maxPastDrift
    )
        log.info(
            { ip, offsetMs: offset, previousOffsetMs: previousOffset },
            "ws.clock_jump",
        );

    return offset;
}

function acquireIpSlot(ip: string): boolean {
    const current = connectionsByIp.get(ip) ?? 0;
    if (current >= config.security.websocket.maxConnectionsPerIp) return false;

    connectionsByIp.set(ip, current + 1);
    return true;
}

function releaseIpSlot(ip: string) {
    const current = connectionsByIp.get(ip);
    if (!current) return;

    if (current <= 1) connectionsByIp.delete(ip);
    else connectionsByIp.set(ip, current - 1);
}

export const websocket = fp(
    async function websocket(app) {
        if (
            pow.tierThresholdIsUnconditional(
                config.security.pow.lockoutTierThreshold,
            )
        ) {
            app.log.warn(
                { threshold: config.security.pow.lockoutTierThreshold },
                "pow.lockout_tier_threshold_unconditional",
            );
        }

        await app.register(fastifyWebsocket, {
            options: {
                clientTracking: true,
                maxPayload: 512,
            },
        });

        metrics.ws.clients.bind(() => clients.all.size);
        metrics.ws.authenticated.bind(() => clients.auth.size);
        /* The one gauge that walks every socket. It is a property read each,
         * no writes, and it happens once per scrape rather than per frame - if
         * that ever stops being true, move it into the publisher's tick. */
        metrics.ws.bufferedMax.bind(() => {
            let most = 0;
            for (const client of clients.all)
                if (client.bufferedAmount > most) most = client.bufferedAmount;
            return most;
        });

        await app.register(async (app) => {
            await app.register(bindUser);

            app.addHook("onRequest", async (request, reply) => {
                const origin = request.headers.origin;
                if (origin === config.frontend.origin) return;

                const ip = getIpAddress(request);

                /* A *missing* Origin is a script: every browser sends one on an
                 * upgrade, so that one still costs a strike. A *mismatched* one
                 * is a real browser pointed at the wrong host - a preview
                 * deploy, a stale bookmark, www vs apex - and striking it was a
                 * trap: the upgrade is refused at HTTP, so the browser reports
                 * only close code 1006 and the frontend retries it like any
                 * other dropped connection, walking the address up the
                 * escalation curve to the half-hour cap for a URL the player
                 * cannot see is wrong. The 403 alone already costs the caller
                 * everything the strike was buying. */
                if (!origin) violation(ip, "origin_missing", request.log);
                else request.log.warn({ ip, origin }, "ws.origin_mismatch");

                return reply.code(403).send();
            });

            app.get(
                "/socket",
                {
                    websocket: true,
                    config: {
                        rateLimit: {
                            max: 20,
                            timeWindow: "10s",
                        },
                    },
                },
                (socket, request) => {
                    const ip = getIpAddress(request);

                    if (ipLockout.isLockedOut(ip)) {
                        /* The remaining time rides along in the close reason so
                         * the client can say how long it is out for and come
                         * back on its own when it expires, instead of leaving
                         * the tab dead until someone thinks to reload. */
                        socket.close(
                            SocketCloseCode.LOCKED_OUT,
                            String(ipLockout.remainingLockoutMs(ip)),
                        );
                        return;
                    }

                    if (!acquireIpSlot(ip)) {
                        socket.close(1008, "too many connections");
                        return;
                    }

                    socket.binaryType = "arraybuffer";
                    const tid = new TemporaryId();
                    const challenge = pow.generate();
                    const difficulty = pow.getDifficulty({
                        onlineCount: clients.all.size,
                        ipConnectionCount: connectionsByIp.get(ip) ?? 0,
                        recentLockouts: ipLockout.lockoutTier(ip),
                    });

                    socket.send(
                        JSON.stringify({
                            challenge,
                            difficulty,
                        }),
                    );

                    let solved = false;
                    let rotationTimer: ReturnType<typeof setTimeout>;
                    let messagesSinceConnect = 0;

                    // Not a violation: a handshake that never completes is a
                    // slow device, not an attack - and the difficulty this
                    // connection was issued is a server-side decision the
                    // client had no say in. Punishing it means every phone
                    // that misses the window feeds the very signal that
                    // raises the difficulty further. The unsolved socket
                    // costs one connection slot, which `maxConnectionsPerIp`
                    // already bounds.
                    const timeout = setTimeout(() => {
                        if (!solved) socket.close(1008, "pow timeout");
                    }, pow.TIMEOUT);

                    socket.once("close", () => {
                        /* Reported here rather than from broadcast(), which has
                         * neither a logger nor the address. Not a violation:
                         * being on a slow link is not something the player
                         * chose, and the drop already costs them a reconnect. */
                        const behind = backpressureDrops.get(socket);
                        if (behind !== undefined)
                            request.log.warn(
                                {
                                    ip,
                                    bufferedAmount: behind,
                                    clients: clients.all.size,
                                },
                                "ws.backpressure_drop",
                            );

                        clients.all.delete(socket);
                        // Only if the map still points at *this* socket: a
                        // duplicate-session kick closes the old socket after
                        // the new one has already claimed the slot, and an
                        // unconditional delete here would drop the live
                        // connection's entry on the kicked one's way out.
                        if (
                            request.user &&
                            clients.auth.get(request.user._id) === socket
                        )
                            clients.auth.delete(request.user._id);
                        releaseIpSlot(ip);

                        broadcastOnline();

                        clearTimeout(timeout);
                        clearTimeout(rotationTimer);
                    });

                    socket.once("message", (data: ArrayBuffer) => {
                        try {
                            const text = new TextDecoder().decode(data);
                            const { nonce } = JSON.parse(text);

                            if (
                                !nonce ||
                                !pow.check(challenge, nonce, difficulty)
                            ) {
                                violation(ip, "pow_nonce", request.log);
                                return socket.close(1008);
                            }

                            solved = true;
                            clearTimeout(timeout);
                        } catch {
                            violation(ip, "pow_malformed", request.log);
                            return socket.close(1007);
                        }

                        rotationTimer = setTimeout(() => {
                            socket.close(
                                SocketCloseCode.SERVICE_RESTART,
                                "session rotation",
                            );
                        }, config.security.websocket.rotation.intervalMs);

                        let messageWindowStart = Date.now();
                        let messageCount = 0;
                        /* This connection's clock as observed, not as assumed:
                         * see `observeClock` below. */
                        let clockOffset: number | null = null;

                        socket.on("message", (data: Uint8Array, isBinary) => {
                            try {
                                if (!isBinary) {
                                    violation(ip, "non_binary", request.log);
                                    return socket.close(1003);
                                }
                                if (!isValidPacket(data.byteLength)) {
                                    violation(ip, "packet_size", request.log);
                                    return socket.close(1007);
                                }

                                const now = Date.now();
                                if (now - messageWindowStart >= 1000) {
                                    messageWindowStart = now;
                                    messageCount = 0;
                                }

                                if (
                                    ++messageCount >
                                    config.security.websocket
                                        .maxMessagesPerSecond
                                ) {
                                    violation(ip, "rate_limit", request.log);
                                    return socket.close(1008, "rate limit");
                                }

                                const message = Envelope.decode(data);

                                if (!message.timestamp) {
                                    violation(
                                        ip,
                                        "missing_timestamp",
                                        request.log,
                                    );
                                    return socket.close(1003);
                                }

                                clockOffset = observeClock({
                                    clientTimestamp: Number(message.timestamp),
                                    previousOffset: clockOffset,
                                    ip,
                                    log: request.log,
                                });

                                if (message.payload !== "client") {
                                    violation(ip, "payload_shape", request.log);
                                    return socket.close(1003);
                                }

                                const { op } = message.client;
                                if (op === undefined || !operations.has(op)) {
                                    violation(
                                        ip,
                                        "unknown_operation",
                                        request.log,
                                    );
                                    return socket.close(1003);
                                }

                                const shouldRotate =
                                    ++messagesSinceConnect >=
                                    config.security.websocket.rotation
                                        .maxMessages;
                                if (shouldRotate) clearTimeout(rotationTimer);

                                const dispatched = operations.get(op)!({
                                    socket,
                                    request,
                                    message,
                                    tid,
                                }).catch((err) => {
                                    /* Anything that is not a WebSocketError is
                                     * a bug in the handler, and it used to be
                                     * logged and dropped. The client is
                                     * waiting on a correlated ack, though, so
                                     * dropping it is not "the request failed"
                                     * but "the connection went quiet": five
                                     * seconds later the frontend gives up on
                                     * the socket, reconnects into the same
                                     * bug, and after ten of those tells the
                                     * player they have no connection. One bad
                                     * handler should cost one refused
                                     * placement, not the session. */
                                    if (!(err instanceof WebSocketError))
                                        request.log.error(
                                            { err, op },
                                            "ws.operation_failed",
                                        );

                                    if (socket.readyState !== socket.OPEN)
                                        return;

                                    const errorMessage = Envelope.encode({
                                        id: tid.nextId,
                                        timestamp: Date.now(),
                                        correlationId: message.id,
                                        error:
                                            err instanceof WebSocketError
                                                ? buildError(err)
                                                : // Nothing more specific to
                                                  // say: the client's own
                                                  // fallback copy covers it.
                                                  {
                                                      code: ErrorCode.ERROR_CODE_UNSPECIFIED,
                                                  },
                                    }).finish();

                                    socket.send(errorMessage);
                                });

                                if (shouldRotate)
                                    dispatched.finally(() =>
                                        socket.close(
                                            SocketCloseCode.SERVICE_RESTART,
                                            "session rotation",
                                        ),
                                    );
                            } catch {
                                violation(ip, "decode_failed", request.log);
                                socket.close(1007);
                            }
                        });

                        clients.all.add(socket);
                        if (request.user) {
                            const existing = clients.auth.get(request.user._id);
                            if (
                                existing &&
                                existing.readyState === existing.OPEN
                            ) {
                                existing.close(
                                    SocketCloseCode.DUPLICATE_SESSION,
                                );
                            }
                            clients.auth.set(request.user._id, socket);

                            /* A reload empties the client's countdown - it is
                             * held in memory - so without this the only way it
                             * learns it still owes a wait is by placing a pixel
                             * and being refused. One wasted click after every
                             * refresh. Sent only when something is actually
                             * owed: absent means "nothing", not "unknown".
                             *
                             * `timestamp` rides along for the same reason the
                             * ack's does: the deadline is in our clock, and the
                             * client re-anchors it against ours rather than
                             * trusting the two to agree. */
                            const until = cooldownUntil(request.user._id);
                            if (until !== undefined) {
                                socket.send(
                                    Envelope.encode({
                                        id: tid.nextId,
                                        timestamp: Date.now(),
                                        server: {
                                            user: { cooldownUntil: until },
                                        },
                                    }).finish(),
                                );
                            }
                        }

                        broadcastOnline();
                    });
                },
            );
        });
    },
    { name: "websocket", dependencies: [] },
);

export const clients = {
    all: new Set<WebSocket>(),
    auth: new Map<bigint, WebSocket>(),
};

/**
 * The number shown to players as "online".
 *
 * Signed-in players, not open sockets. `clients.all` counts connections, and a
 * connection is free: a browser with sixty tabs of the canvas open is sixty
 * entries in it, and one person. That is not a hypothetical - it is how the
 * counter was first found to be wrong - and nothing bounds it except
 * `maxConnectionsPerIp`, which is sized for a household rather than for the
 * honesty of a number on the header.
 *
 * `clients.auth` is keyed by user id and holds at most one socket per account
 * (the duplicate-session kick sees to that), so it is a count of people by
 * construction. Signed-out spectators are not counted at all - there is no
 * identity to count them by, and an anonymous socket is exactly the one that
 * costs nothing to open.
 *
 * Deliberately *not* what feeds `pow.getDifficulty`: that one is a load
 * signal, and load is made of sockets.
 */
export function onlineCount() {
    return clients.auth.size;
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
 * all of them, so a single change costs O(clients) sends and a burst of changes
 * costs O(clients) per change - which is the shape that hurts precisely when
 * there are most people to hurt. The realistic burst is not an attack but a
 * season starting, a deploy, or a network blip reconnecting a stadium at once:
 * a thousand players arriving over ten seconds is a thousand fan-outs to a
 * thousand sockets each. A signed-in client stuck in a reconnect loop is the
 * deliberate version of the same thing, toggling the count on every cycle.
 *
 * Leading and trailing, which is es-toolkit's default: the first change on a
 * quiet server still lands immediately, and the value the churn settles on is
 * always the one clients are left holding.
 *
 * The de-duplication above runs *inside* the throttle rather than in front of
 * it, so the trailing call reads the count as it is when it fires and stays
 * silent if the burst came back to where it started.
 *
 * Note this is not what makes the tab flood harmless - `onlineCount` already
 * ignores signed-out sockets entirely, so that flood never moves the number and
 * never reaches this. This bounds the cost of the changes that are real.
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

function buildError(err: WebSocketError) {
    const payload: any = { code: err.statusCode };
    if (err.data?.until) payload.cooldown = { until: err.data.until };
    if (err.data?.max) payload.bounds = { max: err.data.max };
    /* Length-checked rather than truthiness-checked: `details` is a oneof, so
     * setting an empty palette would still claim that branch and tell the
     * client its season allows no colors at all. */
    const colors = err.data?.colors;
    if (Array.isArray(colors) && colors.length) payload.palette = { colors };
    return payload;
}
