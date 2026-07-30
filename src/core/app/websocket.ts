import fp from "fastify-plugin";
import fastifyWebsocket, { type WebSocket } from "@fastify/websocket";
import { WebSocketError } from "@core/errors";
import { bindUser } from "@core/hooks";
import { Envelope } from "@proto";
import { broadcast, getIpAddress, pow, TemporaryId, webhook } from "@utils";
import { EscalatingLockout } from "@utils/cooldown";
import { SocketCloseCode } from "@protocol";
import type { WebSocketOperation, WebSocketOperationsMap } from "./types";

import { ping } from "@modules/root";
import { pixel } from "@modules/canvas";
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

// Records a violation and, only when it actually arms or escalates a lockout,
// fires the (optional) security webhook. Fire-and-forget with a swallowed
// catch so a webhook hiccup never touches the socket path.
function violation(ip: string) {
    const transition = ipLockout.recordViolation(ip);
    if (transition)
        webhook.security
            .lockout({
                ip,
                tier: transition.tier,
                durationMs: transition.durationMs,
            })
            .catch(() => {});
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
        const reachable = pow.reachableViolations(
            config.security.websocket.lockout.strikesBeforeLockout,
        );

        if (config.security.pow.violationRateThreshold > reachable) {
            app.log.warn(
                {
                    threshold: config.security.pow.violationRateThreshold,
                    reachable,
                    strikesBeforeLockout:
                        config.security.websocket.lockout.strikesBeforeLockout,
                },
                "pow.violation_threshold_unreachable",
            );
        }

        await app.register(fastifyWebsocket, {
            options: {
                clientTracking: true,
                maxPayload: 512,
            },
        });

        await app.register(async (app) => {
            await app.register(bindUser);

            app.addHook("onRequest", async (request, reply) => {
                const origin = request.headers.origin;

                if (!origin || origin !== config.frontend.origin) {
                    violation(getIpAddress(request));
                    return reply.code(403).send();
                }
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
                        socket.close(SocketCloseCode.LOCKED_OUT, "locked out");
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
                        recentViolations: ipLockout.activeViolationCount(ip),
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

                        broadcast(
                            Envelope.encode({
                                id: 0,
                                timestamp: Date.now(),
                                server: { state: { online: clients.all.size } },
                            }).finish(),
                        );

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
                                violation(ip);
                                return socket.close(1008);
                            }

                            solved = true;
                            clearTimeout(timeout);
                        } catch {
                            violation(ip);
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

                        socket.on("message", (data: Uint8Array, isBinary) => {
                            try {
                                if (!isBinary) {
                                    violation(ip);
                                    return socket.close(1003);
                                }
                                if (!isValidPacket(data.byteLength)) {
                                    violation(ip);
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
                                    violation(ip);
                                    return socket.close(1008, "rate limit");
                                }

                                const message = Envelope.decode(data);

                                if (!message.timestamp) {
                                    violation(ip);
                                    return socket.close(1003);
                                }

                                const clientTimestamp = Number(
                                    message.timestamp,
                                );
                                const serverTimestamp = Date.now();

                                if (
                                    clientTimestamp <
                                        serverTimestamp -
                                            config.security.websocket
                                                .maxPastDrift ||
                                    clientTimestamp >
                                        serverTimestamp +
                                            config.security.websocket
                                                .maxFutureDrift
                                ) {
                                    violation(ip);
                                    return socket.close(1003);
                                }

                                if (message.payload !== "client") {
                                    violation(ip);
                                    return socket.close(1003);
                                }

                                const { op } = message.client;
                                if (op === undefined || !operations.has(op)) {
                                    violation(ip);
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
                                    if (!(err instanceof WebSocketError))
                                        return console.error(err);
                                    if (socket.readyState !== socket.OPEN)
                                        return;

                                    const errorMessage = Envelope.encode({
                                        id: tid.nextId,
                                        timestamp: Date.now(),
                                        correlationId: message.id,
                                        error: buildError(err),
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
                                violation(ip);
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
                        }

                        broadcast(
                            Envelope.encode({
                                id: 0,
                                timestamp: Date.now(),
                                server: { state: { online: clients.all.size } },
                            }).finish(),
                        );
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

function buildError(err: WebSocketError) {
    const payload: any = { code: err.statusCode };
    if (err.data?.until) payload.cooldown = { until: err.data.until };
    if (err.data?.max) payload.bounds = { max: err.data.max };
    return payload;
}
