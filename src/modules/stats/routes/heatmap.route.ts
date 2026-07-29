import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { config } from "@core/config";

/**
 * The last render, kept until the canvas actually changes.
 *
 * Keyed on `Heatmap.version` rather than time alone. Time-only caching was
 * what made the map look broken: a placement would not show for up to the
 * whole window server-side *plus* the browser's own copy, so it read as never
 * updating. Now a quiet canvas serves the same bytes indefinitely (no re-render
 * at all), and a busy one refreshes as soon as its short window is up.
 */
let cached: { version: number; until: number; value: Promise<Buffer> } | null =
    null;

export const heatmap: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { game?: string } }
> = {
    method: "GET",
    url: "/heatmap.png",
    schema: {
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                game: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 10,
            timeWindow: "5s",
        },
    },
    async handler(request, response) {
        /* Only the live season for now. A finished one would need its heat
         * persisted at aggregation time - the accumulator is already built
         * there, but nothing writes the image yet. */
        if (
            request.query.game &&
            request.query.game !== request.server.game._id.toString()
        ) {
            throw new EntityNotFoundError("heatmap");
        }

        const heat = request.server.stats.live.heat;

        if (!heat.total) throw new EntityNotFoundError("heatmap");

        const now = Date.now();
        const version = heat.version;

        /* Re-render only when something changed *and* the window is up - one
         * without the other either burns CPU on an idle canvas or serves a
         * stale image while people are painting. */
        if (!cached || (cached.version !== version && cached.until <= now)) {
            const value = heat.render();

            cached = {
                version,
                until: now + config.stats.heatmapTtlMs,
                value,
            };

            // A failed render must not be served for the rest of the window.
            value.catch(() => {
                if (cached?.value === value) cached = null;
            });
        }

        const png = await cached.value;

        /* The version is a genuine content tag, so a client polling for
         * changes gets a 304 instead of the whole image whenever the canvas
         * has been quiet. */
        const etag = `W/"heat-${cached.version}"`;

        if (request.headers["if-none-match"] === etag) {
            return response.code(304).send();
        }

        return response
            .header("Content-Type", "image/png")
            .header("ETag", etag)
            .header(
                "Cache-Control",
                `public, max-age=${Math.max(
                    1,
                    Math.floor(config.stats.heatmapTtlMs / 1000),
                )}, must-revalidate`,
            )
            .code(200)
            .send(png);
    },
};
