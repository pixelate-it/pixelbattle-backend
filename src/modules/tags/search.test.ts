import { describe, expect, test } from "bun:test";
import Fastify, { type RouteOptions } from "fastify";
import { getAll } from "./routes/get-all.route";

/**
 * Schema-level checks for the `q` parameter.
 *
 * Rejected by Fastify's validator before the handler runs, so no repository is
 * needed - the same trick as canvas/routes.test.ts.
 */
async function build() {
    const app = Fastify();

    await app.register(
        async (scope) => {
            scope.route({ ...getAll, config: undefined } as RouteOptions);
        },
        { prefix: "/tags" },
    );

    await app.ready();

    return app;
}

const query = async (search: string) => {
    const app = await build();

    const response = await app.inject({
        method: "GET",
        url: `/tags${search}`,
    });

    await app.close();

    return response;
};

describe("GET /tags?q=", () => {
    test("rejects a term that could never be a tag name", async () => {
        /* Nothing legal contains these, so a term carrying one is either a
         * mistake or an attempt at the regex - either way it should not reach
         * the database. */
        for (const term of ["%2E*", "a%20b", "%28a%2B%29%2B", "%2F.*%2F"]) {
            expect((await query(`?q=${term}`)).statusCode).toBe(400);
        }
    });

    test("rejects a term longer than any name", async () => {
        expect((await query("?q=abcdefghijkl")).statusCode).not.toBe(400);
        expect((await query("?q=abcdefghijklm")).statusCode).toBe(400);
        // Empty means "no filter", which is spelt by omitting q entirely.
        expect((await query("?q=")).statusCode).toBe(400);
    });

    test("accepts every character a tag name may hold", async () => {
        expect((await query("?q=aZ0_-")).statusCode).not.toBe(400);
    });

    test("still pages, so a search is not capped differently from a listing", async () => {
        expect((await query("?q=void&limit=50&skip=10")).statusCode).not.toBe(
            400,
        );
        expect((await query("?q=void&limit=101")).statusCode).toBe(400);
    });
});
