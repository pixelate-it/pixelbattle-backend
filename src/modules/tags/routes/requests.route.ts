import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import type { MongoUser } from "@modules/users/entity";
import {
    LIMIT_SCHEMA,
    requireOwnedTag,
    SKIP_SCHEMA,
    SNOWFLAKE_PARAM,
} from "../types";
import { serializeTagRequest } from "./serialize";

export const requests: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/:id/requests",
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
        const tag = await requireOwnedTag(request, request.params.id);
        const { limit = 25, skip = 0 } = request.query;

        const pending = await request.server.repository.tagRequests.findPending(
            tag._id,
            limit,
            skip,
        );

        /* One batched lookup rather than a findById per row - a full page is
         * 25 sequential round-trips otherwise, cached or not. */
        const users = await request.server.repository.users.collection
            .find({ _id: { $in: pending.map((item) => item.user) } })
            .project<Pick<MongoUser, "_id" | "username">>({
                _id: 1,
                username: 1,
            })
            .toArray();

        const byId = new Map(users.map((user) => [user._id, user]));

        return response
            .code(200)
            .send(
                pending.map((item) =>
                    serializeTagRequest(item, byId.get(item.user)),
                ),
            );
    },
};
