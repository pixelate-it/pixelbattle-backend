import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { AuthInfo } from "@modules/users";
import type { PossibleConnectionData } from "./types";
import { EntityNotFoundError, NotAuthorizedError } from "@core/errors/api";
// Leaf import - the users module must not depend on the whole tags barrel.
import { serializeTagRef } from "@modules/tags/routes/serialize";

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

        /* Resolved rather than sent raw. `user.tag` is a snowflake, so
         * spreading the document handed clients an id where every one of them
         * wanted a name - the profile modal rendered it straight into "#{tag}".
         * Null when the tag was disbanded out from under the membership. */
        const tag = user.tag
            ? await request.server.repository.tags.findById(user.tag)
            : null;

        return response.code(200).send({
            ...user,
            tag: tag ? serializeTagRef(tag) : null,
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
