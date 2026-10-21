import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";
import { serializeProfile } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { selfOf } from "@core/hooks";
import { UserRole } from "../entity";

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
        /* A banned player still gets their own profile: its `banned` is how
         * the client learns of the ban, and a 401 here read as signed out. */
        const self = selfOf(request);
        if (isSelf && !self) throw new NotAuthorizedError();

        const user = isSelf
            ? self!
            : await request.server.repository.users.findById(
                  BigInt(request.params.id),
              );
        if (!user) throw new EntityNotFoundError("user");

        return response
            .code(200)
            .send(
                await serializeProfile(
                    request.server,
                    user,
                    isSelf,
                    isSelf ||
                        (request.user?.role ?? UserRole.User) >=
                            UserRole.Academy,
                ),
            );
    },
};
