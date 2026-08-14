import fp from "fastify-plugin";
import fastifyWebsocket from "@fastify/websocket";
import { throttle } from "es-toolkit";
import { bindUser } from "@core/hooks";
import { Envelope } from "@proto";
import {
    backpressureDrops,
    broadcast,
    getIpAddress,
    metrics,
    pow,
} from "@utils";
import { SocketCloseCode } from "@protocol";
import { config } from "@core/config";

import { ping } from "@modules/root";
import { cooldownUntil, pixel } from "@modules/canvas";

import { clients, onlineCount } from "./clients";
import {
    admit,
    createSocketState,
    disposeSocketState,
    handleEnvelope,
    handleHandshake,
    openSocket,
    releaseIpSlot,
    violation,
} from "./lifecycle";
import { SOCKET_OPEN } from "./types";
import type { WebSocketOperation, WebSocketOperationsMap } from "./types";
import type { WebSocket } from "@fastify/websocket";

const list: WebSocketOperation[] = [ping, pixel];
const operations: WebSocketOperationsMap = new Map(
    list.map(({ payload, handler }) => [payload, handler]),
);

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
            for (const client of clients.all) {
                const buffered = (client as WebSocket).bufferedAmount;
                if (buffered > most) most = buffered;
            }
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

                    const admitted = admit(ip);
                    if (!admitted.ok) {
                        socket.close(admitted.code, admitted.reason);
                        return;
                    }

                    socket.binaryType = "arraybuffer";

                    const state = createSocketState({
                        app: request.server,
                        user: request.user,
                        auth: request.auth,
                        ip,
                        log: request.log,
                    });

                    openSocket(socket, state);

                    socket.once("close", () => {
                        /* Reported here rather than from the fanout, which has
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

                        disposeSocketState(state);
                    });

                    socket.once("message", (data: ArrayBuffer) => {
                        if (!handleHandshake(socket, state, data)) return;

                        socket.on("message", (data: Uint8Array, isBinary) =>
                            handleEnvelope(
                                socket,
                                state,
                                operations,
                                data,
                                isBinary,
                            ),
                        );

                        register(socket, state.connection.user, state);
                    });
                },
            );
        });
    },
    { name: "websocket", dependencies: [] },
);

/**
 * Puts a solved connection on the books, kicking whatever the same player had
 * open before it.
 */
function register(
    socket: WebSocket,
    user: { _id: bigint } | null,
    state: ReturnType<typeof createSocketState>,
) {
    clients.all.add(socket);

    if (user) {
        const existing = clients.auth.get(user._id);
        if (existing && existing.readyState === SOCKET_OPEN)
            existing.close(SocketCloseCode.DUPLICATE_SESSION);

        clients.auth.set(user._id, socket);

        /* A reload empties the client's countdown - it is held in memory - so
         * without this the only way it learns it still owes a wait is by
         * placing a pixel and being refused. One wasted click after every
         * refresh. Sent only when something is actually owed: absent means
         * "nothing", not "unknown".
         *
         * `timestamp` rides along for the same reason the ack's does: the
         * deadline is in our clock, and the client re-anchors it against ours
         * rather than trusting the two to agree. */
        const until = cooldownUntil(user._id);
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
