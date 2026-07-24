import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { AuthInfo } from "@modules/users";
import type { PossibleConnectionData } from "./types";
import { EntityNotFoundError, NotAuthorizedError } from "@core/errors/api";

export const get: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    oneOf: [
                        {
                            type: "string",
                            const: "me",
                        },
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$",
                        },
                    ],
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const isSelf = request.params.id === "me";
        if (isSelf && !request.user) throw new NotAuthorizedError();

        const user = isSelf
            ? request.user!
            : await request.server.repository.users.findById(
                  BigInt(request.params.id),
              );
        if (!user) throw new EntityNotFoundError("user");

        return response.code(200).send({
            ...user,
            connections: Object.fromEntries(
                Object.entries<PossibleConnectionData>(
                    user.connections as unknown as Record<
                        keyof AuthInfo,
                        PossibleConnectionData
                    >,
                ).filter(([_, value]) => value && (isSelf || value.visible)),
            ),
        });
    },
};
