import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { MongoUser } from "@modules/users/entity";
import {
    LIMIT_SCHEMA,
    requireTag,
    SKIP_SCHEMA,
    SNOWFLAKE_PARAM,
} from "../types";

export const members: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/:id/members",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: { limit: LIMIT_SCHEMA, skip: SKIP_SCHEMA },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const tag = await requireTag(request, request.params.id);
        const { limit = 25, skip = 0 } = request.query;

        /* Membership lives on the user, not in an array on the tag - a
         * five-thousand-entry array is the wrong shape for a document, and the
         * { tag: 1 } index on users already exists for exactly this. */
        const users = await request.server.repository.users.collection
            .find({ tag: tag._id })
            .project<Pick<MongoUser, "_id" | "username" | "role" | "avatar">>({
                _id: 1,
                username: 1,
                role: 1,
                avatar: 1,
            })
            .sort({ _id: 1 })
            .skip(skip)
            .limit(limit)
            .toArray();

        return response.code(200).send(users);
    },
};
