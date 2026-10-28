import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { config } from "@core/config";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

/**
 * The last render, kept until the canvas actually changes.
 *
 * Keyed on `Heatmap.version` rather than time alone. Time-only caching was
 * what made the map look broken: a placement would not show for up to the
 * whole window server-side *plus* the browser's own copy, so it read as never
 * updating. Now a quiet canvas serves the same bytes indefinitely (no re-render
 * at all), and a busy one refreshes as soon as its short window is up.
 */
let cached: {
    /**
     * Which season this render is of.
     *
     * The TTL and the version together were not enough. `Heatmap.reset()` bumps
     * the version on a season start, but the re-render condition needs the
     * window to be up as well - so a scrape taken a moment before the flip kept
     * serving the previous season's image, at the previous season's dimensions,
     * with a `W/"heat-<old version>"` ETag that 304s a client that already has
     * it. `season.route.ts`'s own cache keys on the game id for exactly this
     * reason; this one now does too.
     */
    game: bigint;
    version: number;
    until: number;
    value: Promise<Buffer>;
} | null = null;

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
                game: SNOWFLAKE_PARAM,
            },
        },
    },
    config: { rateLimit: limit("cached") },
    async handler(request, response) {
        /* Only the live season. A finished one would need its heat persisted at
         * aggregation time, and nothing does that - `aggregateSeason` used to at
         * least build the accumulator, but it built it every run and no caller
         * ever read it, so it was dropped rather than left as a cost with no
         * reader. Reinstating it is the easy half of the feature. */
        if (
            request.query.game &&
            request.query.game !== request.server.game.id.toString()
        ) {
            throw new EntityNotFoundError("heatmap");
        }

        const heat = request.server.stats.live.heat;

        if (!heat.total) throw new EntityNotFoundError("heatmap");

        const now = Date.now();
        const version = heat.version;
        const game = request.server.game.id;

        /* Re-render only when something changed *and* the window is up - one
         * without the other either burns CPU on an idle canvas or serves a
         * stale image while people are painting.
         *
         * A season change is the exception, and jumps the window: the cached
         * bytes are not a slightly-old picture of this map, they are a picture of
         * a different one. */
        if (
            !cached ||
            cached.game !== game ||
            (cached.version !== version && cached.until <= now)
        ) {
            const value = heat.render();

            cached = {
                game,
                version,
                until: now + config.stats.heatmapTtlMs,
                value,
            };

            // A failed render must not be served for the rest of the window.
            value.catch(() => {
                if (cached?.value === value) cached = null;
            });
        }

        /* Held locally: `cached` is shared, and another request can replace it
         * (or a failed render clear it) while this one awaits. Read back after
         * the await, it labelled these bytes with another render's ETag - or
         * was null, and answered 500. */
        const entry = cached;
        const png = await entry.value;

        /* The version is a genuine content tag, so a client polling for
         * changes gets a 304 instead of the whole image whenever the canvas
         * has been quiet. */
        /* The season goes in it too. `version` counts up from 0 per process, so
         * after a restart a client holding `heat-5` from the previous season
         * would be told 304 for an image of a different one. */
        const etag = `W/"heat-${entry.game}-${entry.version}"`;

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
