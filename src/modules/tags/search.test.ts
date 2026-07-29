import { describe, expect, test } from "bun:test";
import Fastify, { type RouteOptions } from "fastify";
import { nameSearchFilter } from "./repository";
import { getAll } from "./routes/get-all.route";

describe("nameSearchFilter", () => {
    test("matches a substring, ignoring case", () => {
        /* Substring rather than prefix: the search exists to reach a tag you
         * half-remember, and at twelve characters the extra noise is nil. */
        const filter = nameSearchFilter("Void");

        expect(filter.name.$options).toBe("i");
        expect(new RegExp(filter.name.$regex, "i").test("devoid")).toBe(true);
        expect(new RegExp(filter.name.$regex, "i").test("VOIDER")).toBe(true);
        expect(new RegExp(filter.name.$regex, "i").test("vid")).toBe(false);
    });

    test("never returns a disbanded tag", () => {
        /* The name index is unique only among live tags, so a disbanded one
         * can share a name with its replacement - without this the search
         * would surface both and half of them would 404 on click. */
        expect(nameSearchFilter("void").disbandedAt).toBeNull();
    });

    test("escapes the term instead of trusting the schema", () => {
        /* SEARCH_SCHEMA already rules these out, so this is about what happens
         * the day someone loosens it: the term has to arrive at Mongo as a
         * literal, never as a pattern the caller wrote. */
        const wildcard = new RegExp(nameSearchFilter(".*").name.$regex);

        expect(wildcard.test("anything")).toBe(false);
        expect(wildcard.test("x.*y")).toBe(true);

        // A backtracking bomb has to come out inert too - literal, not a loop.
        const bomb = new RegExp(nameSearchFilter("(a+)+$").name.$regex);

        expect(bomb.test("(a+)+$")).toBe(true);
        expect(bomb.test("aaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    });

    test("keeps a hyphen literal, which is the one name character that could bite", () => {
        // Legal in a tag name, and a range operator inside a character class.
        expect(
            new RegExp(nameSearchFilter("a-z").name.$regex).test("a-z"),
        ).toBe(true);
        expect(new RegExp(nameSearchFilter("a-z").name.$regex).test("b")).toBe(
            false,
        );
    });
});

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
