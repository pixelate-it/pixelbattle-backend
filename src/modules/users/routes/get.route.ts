import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";
import { serializeProfile } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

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
                        SNOWFLAKE_PARAM,
                    ],
                },
            },
        },
    },
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const isSelf = request.params.id === "me";
        if (isSelf && !request.user) throw new NotAuthorizedError();

        const user = isSelf
            ? request.user!
            : await request.server.repository.users.findById(
                  BigInt(request.params.id),
              );
        if (!user) throw new EntityNotFoundError("user");

        return response
            .code(200)
            .send(await serializeProfile(request.server, user, isSelf));
    },
};
