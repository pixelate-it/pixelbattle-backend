import { describe, expect, test } from "bun:test";
import Fastify, { type RouteOptions } from "fastify";
import { config } from "@core/config";
import { rollback } from "./routes/rollback.route";

/**
 * Schema-level checks for the rollback route.
 *
 * Everything here is rejected by Fastify's validator *before* the handler
 * runs, so no repository, canvas or JWT decorator is needed - which is the
 * only reason a destructive route can be covered at this level at all. The
 * handler's own behaviour lives in rollback.test.ts (what it restores) and in
 * the manual end-to-end pass.
 */
async function build() {
    const app = Fastify();

    await app.register(
        async (scope) => {
            // rateLimit needs the plugin; it plays no part in validation.
            scope.route({ ...rollback, config: undefined } as RouteOptions);
        },
        { prefix: "/pixels" },
    );

    await app.ready();

    return app;
}

const post = async (payload: object) => {
    const app = await build();

    const response = await app.inject({
        method: "POST",
        url: "/pixels/rollback",
        payload,
    });

    await app.close();

    return response;
};

const VALID = { id: "561585916579422208", hours: 3, apply: false };

describe("POST /pixels/rollback", () => {
    test("registers", async () => {
        const app = await build();

        expect(
            app.findRoute({ method: "POST", url: "/pixels/rollback" }),
        ).toBeTruthy();

        await app.close();
    });

    test("rejects a window the config does not allow", async () => {
        /* The bound is what stops "roll back everything" being one keystroke
         * away from "roll back the last hour". */
        const max = config.moderation.rollback.maxHours;

        expect((await post({ ...VALID, hours: max })).statusCode).not.toBe(400);
        expect((await post({ ...VALID, hours: max + 1 })).statusCode).toBe(400);
        // Zero hours would match nothing but still replay the whole recording.
        expect((await post({ ...VALID, hours: 0 })).statusCode).toBe(400);
        expect((await post({ ...VALID, hours: -1 })).statusCode).toBe(400);
    });

    test("requires a snowflake, not any string", async () => {
        expect((await post({ hours: 3, apply: false })).statusCode).toBe(400);
        expect((await post({ ...VALID, id: "me" })).statusCode).toBe(400);
        expect((await post({ ...VALID, id: "0" })).statusCode).toBe(400);
    });

    test("will not run without an explicit apply", async () => {
        /* This is the whole reason `apply` is required rather than an optional
         * `dryRun` that defaults to false. Fastify's AJV is configured to
         * *strip* unknown properties rather than reject them, so a caller who
         * misspelt an opt-out flag would have got a live rollback instead of a
         * validation error. With `apply` required, a typo is a 400. */
        const { apply: _drop, ...withoutFlag } = VALID;

        expect((await post(withoutFlag)).statusCode).toBe(400);
        expect((await post({ ...withoutFlag, aply: true })).statusCode).toBe(
            400,
        );
    });

    test("accepts the shape the moderator UI sends", async () => {
        const response = await post({
            ...VALID,
            apply: true,
            ban: true,
            reason: "spam",
            until: Date.now() + 86_400_000,
        });

        /* Past validation - it then fails on the missing decorators, which is
         * as far as this harness can go. 400 would mean the schema rejected
         * something the UI legitimately sends. */
        expect(response.statusCode).not.toBe(400);
    });
});
