import { describe, expect, test } from "bun:test";
import Fastify, { type RouteOptions } from "fastify";
import { patch } from "./routes/patch.route";
import { post } from "./routes/post.route";

const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();

/**
 * Schema-level checks for the scheduling routes.
 *
 * The handler is replaced: everything here is decided by Fastify's validator
 * before it would run, and standing one up would need the whole game service
 * behind it. `rateLimit` needs the plugin, and plays no part in validation.
 */
interface Route {
    method: unknown;
    url: string;
    schema?: unknown;
}

async function send(route: Route, url: string, payload: object) {
    const app = Fastify();

    await app.register(
        async (scope) => {
            scope.route({
                method: route.method,
                url: route.url,
                schema: route.schema,
                handler: async () => ({ ok: true }),
            } as RouteOptions);
        },
        { prefix: "/game" },
    );

    await app.ready();

    const response = await app.inject({
        method: route.method as "POST",
        url,
        payload,
    });

    await app.close();

    return response;
}

describe("POST /game", () => {
    test("accepts an open-ended season", async () => {
        /* Fastify's AJV coerces types, so null also satisfies an integer
         * branch (as 0) - which made `oneOf: [integer, null]` reject it for
         * matching *both*. An open-ended season could not be scheduled at
         * all, and the error named a schema keyword rather than a field. */
        const response = await send(post, "/game", {
            startsAt: NOW,
            endsAt: null,
        });

        expect(response.statusCode).toBe(200);
    });

    test("accepts an end date", async () => {
        const response = await send(post, "/game", {
            startsAt: NOW,
            endsAt: NOW + 60_000,
        });

        expect(response.statusCode).toBe(200);
    });

    test("still refuses an end date that is not a time", async () => {
        const response = await send(post, "/game", {
            startsAt: NOW,
            endsAt: "tomorrow",
        });

        expect(response.statusCode).toBe(400);
    });

    test("still requires a start", async () => {
        expect((await send(post, "/game", { endsAt: null })).statusCode).toBe(
            400,
        );
    });
});

describe("PATCH /game/:id", () => {
    test("accepts clearing the end date", async () => {
        // "current" is a legal id here, and the one an admin actually edits.
        const response = await send(patch, "/game/current", { endsAt: null });

        expect(response.statusCode).toBe(200);
    });

    test("accepts moving the end date", async () => {
        const response = await send(patch, "/game/current", {
            endsAt: NOW + 60_000,
        });

        expect(response.statusCode).toBe(200);
    });
});
