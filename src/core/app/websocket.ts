import fp from "fastify-plugin";
import fastifyWebsocket, { type WebSocket } from "@fastify/websocket";
import { WebSocketError } from "@core/errors";
import { bindUser } from "@core/hooks";
import { Envelope } from "@proto";
import { broadcast, getIpAddress, pow, TemporaryId } from "@utils";
import type { WebSocketOperation, WebSocketOperationsMap } from "./types";

import { ping } from "@modules/root";
import { pixel } from "@modules/canvas";
import { config } from "@core/config";

const isValidPacket = (length: number) => length >= 8 && length <= 256;
const list: WebSocketOperation[] = [ping, pixel];
const operations: WebSocketOperationsMap = new Map(
    list.map(({ payload, handler }) => [payload, handler])
);

const connectionsByIp = new Map<string, number>();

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
        await app.register(fastifyWebsocket, {
            options: {
                clientTracking: true,
                maxPayload: 512
            }
        });

        await app.register(async (app) => {
            await app.register(bindUser);

            app.get(
                "/socket",
                {
                    websocket: true,
                    config: {
                        rateLimit: {
                            max: 20,
                            timeWindow: "10s"
                        }
                    }
                },
                (socket, request) => {
                    const ip = getIpAddress(request);

                    if (!acquireIpSlot(ip)) {
                        socket.close(1008, "too many connections");
                        return;
                    }

                    socket.binaryType = "arraybuffer";
                    const tid = new TemporaryId();
                    const challenge = pow.generate();

                    socket.send(
                        JSON.stringify({
                            challenge,
                            difficulty: pow.DIFFICULTY
                        })
                    );

                    let solved = false;

                    const timeout = setTimeout(() => {
                        if (!solved) socket.close(1008);
                    }, pow.TIMEOUT);

                    socket.once("close", () => {
                        clients.all.delete(socket);
                        if (request.user) clients.auth.delete(request.user._id);
                        releaseIpSlot(ip);

                        broadcast(
                            Envelope.encode({
                                id: 0,
                                timestamp: Date.now(),
                                server: { state: { online: clients.all.size } }
                            }).finish()
                        );

                        clearTimeout(timeout);
                    });

                    socket.once("message", (data: ArrayBuffer) => {
                        try {
                            const text = new TextDecoder().decode(data);
                            const { nonce } = JSON.parse(text);

                            if (!nonce || !pow.check(challenge, nonce)) {
                                return socket.close(1008);
                            }

                            solved = true;
                            clearTimeout(timeout);
                        } catch {
                            return socket.close(1007);
                        }

                        let messageWindowStart = Date.now();
                        let messageCount = 0;

                        socket.on("message", (data: Uint8Array, isBinary) => {
                            try {
                                if (!isBinary) return socket.close(1003);
                                if (!isValidPacket(data.byteLength))
                                    return socket.close(1007);

                                const now = Date.now();
                                if (now - messageWindowStart >= 1000) {
                                    messageWindowStart = now;
                                    messageCount = 0;
                                }

                                if (
                                    ++messageCount >
                                    config.security.websocket
                                        .maxMessagesPerSecond
                                )
                                    return socket.close(1008, "rate limit");

                                const message = Envelope.decode(data);

                                if (!message.timestamp)
                                    return socket.close(1003);

                                const clientTimestamp = Number(
                                    message.timestamp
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
                                    return socket.close(1003);
                                }

                                if (message.payload !== "client")
                                    return socket.close(1003);

                                const { op } = message.client;
                                if (op === undefined) return socket.close(1003);
                                if (!operations.has(op))
                                    return socket.close(1003);

                                operations.get(op)!({
                                    socket,
                                    request,
                                    message,
                                    tid
                                }).catch((err) => {
                                    if (!(err instanceof WebSocketError))
                                        return console.error(err);
                                    if (socket.readyState !== socket.OPEN)
                                        return;

                                    const errorMessage = Envelope.encode({
                                        id: tid.nextId,
                                        timestamp: Date.now(),
                                        correlationId: message.id,
                                        error: buildError(err)
                                    }).finish();

                                    socket.send(errorMessage);
                                });
                            } catch {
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
                                existing.close(1000);
                            }
                            clients.auth.set(request.user._id, socket);
                        }

                        broadcast(
                            Envelope.encode({
                                id: 0,
                                timestamp: Date.now(),
                                server: { state: { online: clients.all.size } }
                            }).finish()
                        );
                    });
                }
            );
        });
    },
    { name: "websocket", dependencies: [] }
);

export const clients = {
    all: new Set<WebSocket>(),
    auth: new Map<bigint, WebSocket>()
};

function buildError(err: WebSocketError) {
    const payload: any = { code: err.statusCode };
    if (err.data?.until) payload.cooldown = { until: err.data.until };
    if (err.data?.max) payload.bounds = { max: err.data.max };
    return payload;
}
