import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { limit } from "@core/rate-limit";
import { tagRefs } from "./tags";

/**
 * Every tag's territory score over all finished seasons - the campaign,
 * the part of the territories that outlives a season.
 *
 * Summed from the stored season rows on every read rather than kept, so it
 * cannot drift from them; only changes when a season finishes aggregating,
 * which the cache lifetime reflects.
 */
export const campaign: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/campaign",
    schema: {
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                limit: { type: "integer", minimum: 1, maximum: 100 },
                skip: { type: "integer", minimum: 0, maximum: 100_000 },
            },
        },
    },
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const { limit = 25, skip = 0 } = request.query;
        const repository = request.server.repository.territories;

        const [entries, total] = await Promise.all([
            repository.campaign(limit, skip),
            repository.campaignSize(),
        ]);

        response.header("Cache-Control", "public, max-age=60");

        return response.code(200).send({
            total,
            entries: entries.map((entry) => ({
                ...entry,
                score: Math.round(entry.score * 100) / 100,
            })),
            tags: await tagRefs(
                request.server,
                entries.map((entry) => entry.tag),
            ),
        });
    },
};
