import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { LIMIT_SCHEMA, SKIP_SCHEMA } from "../types";
import { serializeTag } from "./serialize";

export const getAll: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/",
    schema: {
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
        const { limit = 25, skip = 0 } = request.query;

        const tags = await request.server.repository.tags.list(limit, skip);

        /* `memberCount` is the cached figure here, not a measured one - listing
         * N tags must not mean N counts. The single-tag route is where it gets
         * reconciled. */
        return response.code(200).send(tags.map((tag) => serializeTag(tag)));
    },
};
