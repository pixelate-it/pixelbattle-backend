import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { fromBinary, toBinary, create } from "@bufbuild/protobuf";
import type { MongoUser } from "@models";
import { EnvelopeSchema } from "@proto";
import { TemporaryId } from "@utils";
import { WebSocketError } from "@core/errors";

declare module "fastify" {
    interface FastifyRequest {
        temporaryid: TemporaryId;
        sid: bigint | null;
        user: MongoUser | null;
    }
}

export const socket: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { z: string } }
> = {
    method: "GET",
    url: "/socket",
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s"
        }
    },
    handler(_request, response) {
        return response.send();
    },
    async wsHandler(socket, request) {
        socket.binaryType = "arraybuffer";

        request.user = null;
        request.sid = null;

        try {
            const payload = await request.jwtVerify<{
                sub: string;
                sid: string;
            }>();

            const sid = BigInt(payload.sid);
            const session =
                await request.server.repository.sessions.findById(sid);

            if (session) {
                const user = await request.server.repository.users.findById(
                    BigInt(payload.sub)
                );

                if (user) {
                    request.user = user;
                    request.sid = sid;
                }
            }
        } catch (e) {}

        request.temporaryid = new TemporaryId();

        socket.on("message", (data: Uint8Array, isBinary) => {
            try {
                if (!isBinary) return socket.close(1003);
                if (data.byteLength > 256) return socket.close(1009);
                if (data.byteLength < 8) return socket.close(1007);

                const message = fromBinary(EnvelopeSchema, data);

                if (!message.timestamp) return socket.close(1003);

                if (message.payload.case !== "client")
                    return socket.close(1003);
                const clientMessage = message.payload.value;

                if (clientMessage.msg.case === undefined)
                    return socket.close(1003);
                if (!request.server.operations.has(clientMessage.msg.case))
                    return socket.close(1003);

                if (!message.payload) return socket.close(1003);
                if (!request.server.operations.has(message.payload.case))
                    return socket.close(1003);

                request.server.operations
                    .get(message.payload.case)!
                    .handler(message, socket, request)
                    .catch((err) => {
                        if (!(err instanceof WebSocketError))
                            return console.error(err);
                        if (socket.readyState !== socket.OPEN) return;

                        const payload: any = {
                            code: err.statusCode
                        };

                        if (err.data?.until) {
                            payload.cooldown = { until: err.data.until };
                        }

                        if (err.data?.max) {
                            payload.bounds = { max: err.data.max };
                        }

                        const errorMessage = toBinary(
                            EnvelopeSchema,
                            create(EnvelopeSchema, {
                                id: request.temporaryid.nextId,
                                timestamp: BigInt(Date.now()),
                                correlationId: message.id,
                                payload: {
                                    case: "error",
                                    value: payload
                                }
                            })
                        );

                        socket.send(errorMessage);
                    });
            } catch (err) {
                console.error(err);
                return socket.close(1007);
            }
        });
    }
};
