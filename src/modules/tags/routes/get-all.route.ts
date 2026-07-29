import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { LIMIT_SCHEMA, SEARCH_SCHEMA, SKIP_SCHEMA } from "../types";
import { serializeTag } from "./serialize";

export const getAll: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { limit?: number; skip?: number; q?: string } }
> = {
    method: "GET",
    url: "/",
    schema: {
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                limit: LIMIT_SCHEMA,
                skip: SKIP_SCHEMA,
                /* A name filter, not a separate endpoint: the response shape,
                 * the pagination and the disbanded filter are all identical,
                 * and a /tags/search would only be those three things again. */
                q: SEARCH_SCHEMA,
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
        const { limit = 25, skip = 0, q } = request.query;

        const tags = q
            ? await request.server.repository.tags.search(q, limit, skip)
            : await request.server.repository.tags.list(limit, skip);

        /* `memberCount` is the cached figure here, not a measured one - listing
         * N tags must not mean N counts. The single-tag route is where it gets
         * reconciled. */
        return response.code(200).send(tags.map((tag) => serializeTag(tag)));
    },
};
