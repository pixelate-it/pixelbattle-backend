import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

/**
 * Renders every `Date` in a response payload as epoch ms.
 *
 * Builds a fresh object/array at every level rather than writing through the
 * one handed in - that payload is often the exact row `BaseRepository` just
 * cached, not a copy a route made for the response, so mutating it in place
 * corrupted the cache itself: a `Date` field came back as a `number` for
 * every reader sharing that cache entry until its TTL expired, which is how
 * `player.banned.until > new Date()` silently stopped working after the
 * first `GET /bans/:id` served it.
 */
export function normalize(payload: any): any {
    if (payload === null || typeof payload !== "object") {
        return payload;
    }

    if (payload instanceof Date) {
        return payload.getTime();
    }

    if (Array.isArray(payload)) {
        return payload.map((item) => normalize(item));
    }

    const result: Record<string, unknown> = {};

    for (const key of Object.keys(payload)) {
        result[key] = normalize(payload[key]);
    }

    return result;
}

export const hooks = fp(
    async function hooks(app: FastifyInstance) {
        app.addHook("preSerialization", async (request, response, payload) => {
            return normalize(payload);
        });
    },
    {
        name: "hooks",
        dependencies: [],
    },
);
