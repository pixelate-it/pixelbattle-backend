import { afterEach, describe, expect, test } from "bun:test";
import Fastify from "fastify";
import { config } from "@core/config";
import { limit } from "@core/rate-limit";
import { rateLimit } from "./rate-limit";
import { NotAuthorizedError } from "@modules/auth/errors";
import { ApiError } from "@core/errors/api";

/**
 * The limiter as it is wired, on a bare Fastify.
 *
 * The `rateLimit` plugin is what `core/index.ts` boots, so what is exercised here is
 * the real registration - the floor, the per-tier hooks and the ceiling - and
 * not a copy of it. The only stand-ins are the auth hooks: `x-user` plays the
 * part of `bindUser`, and `x-ip` of the tunnel's `cf-connecting-ip`.
 */
async function build() {
    config.trustCloudflare = true;
    const app = Fastify();

    // What the real errorHandler does with an ApiError, without the plugin.
    app.setErrorHandler((error, _request, reply) => {
        if (error instanceof ApiError)
            return reply.code(error.statusCode).send({ code: error.message });

        return reply.code(500).send();
    });

    await app.register(rateLimit);

    await app.register(async (scope) => {
        scope.decorateRequest("user", null);

        scope.addHook("preHandler", async (request) => {
            const id = request.headers["x-user"];
            if (!id) throw new NotAuthorizedError();

            // Only `id` is read by the limiter's key.
            (request as unknown as { user: { id: string } }).user = {
                id: id as string,
            };
        });

        scope.route({
            method: "POST",
            url: "/guarded",
            config: { rateLimit: limit("sensitive") },
            handler: async () => ({ ok: true }),
        });
    });

    app.route({
        method: "GET",
        url: "/public",
        config: { rateLimit: limit("heavy") },
        handler: async () => ({ ok: true }),
    });

    await app.ready();

    return app;
}

const guarded = (
    app: Awaited<ReturnType<typeof build>>,
    user?: string,
    ip = "1.1.1.1",
) =>
    app.inject({
        method: "POST",
        url: "/guarded",
        headers: {
            ...(user ? { "x-user": user } : {}),
            "cf-connecting-ip": ip,
        },
    });

const originalTrust = config.trustCloudflare;
const ceiling = { ...config.security.rateLimit };

afterEach(() => {
    config.trustCloudflare = originalTrust;
    Object.assign(config.security.rateLimit, ceiling);
});

describe("a user-keyed tier", () => {
    test("budgets each account separately, whatever address they share", async () => {
        const app = await build();

        // `sensitive` is 5 per window.
        for (let i = 0; i < 5; i++)
            expect((await guarded(app, "a")).statusCode).toBe(200);

        expect((await guarded(app, "a")).statusCode).toBe(429);

        // Same address, different account: untouched.
        expect((await guarded(app, "b")).statusCode).toBe(200);

        await app.close();
    });

    test("follows the account across addresses", async () => {
        const app = await build();

        for (let i = 0; i < 5; i++)
            expect((await guarded(app, "a", `1.1.1.${i}`)).statusCode).toBe(
                200,
            );

        // A script rotating addresses is still one account.
        expect((await guarded(app, "a", "9.9.9.9")).statusCode).toBe(429);

        await app.close();
    });

    /* Regression: an account was the only key, so every extra account behind
     * one address was another full budget - held back only by the ceiling,
     * which is sized for a whole NAT. */
    test("holds one address to a few accounts' worth, however many it has", async () => {
        config.security.rateLimit.userAddressFactor = 2;

        const app = await build();

        // `sensitive` is 5 per account; twice that for the address.
        for (let i = 0; i < 10; i++)
            expect((await guarded(app, `acct${i}`)).statusCode).toBe(200);

        const refused = await guarded(app, "fresh-account");
        expect(refused.statusCode).toBe(429);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);

        // The same account from elsewhere is its own business.
        expect(
            (await guarded(app, "fresh-account", "2.2.2.2")).statusCode,
        ).toBe(200);

        await app.close();
    });

    test("is not spent by a request the auth hook refuses", async () => {
        const app = await build();

        for (let i = 0; i < 10; i++)
            expect((await guarded(app)).statusCode).toBe(401);

        // Nothing of the account's budget went to the anonymous calls.
        expect((await guarded(app, "a")).statusCode).toBe(200);

        await app.close();
    });
});

describe("an ip-keyed tier", () => {
    test("budgets each address separately", async () => {
        const app = await build();
        const get = (ip: string) =>
            app.inject({
                method: "GET",
                url: "/public",
                headers: { "cf-connecting-ip": ip },
            });

        // `heavy` is 20 per window.
        for (let i = 0; i < 20; i++)
            expect((await get("1.1.1.1")).statusCode).toBe(200);

        const refused = await get("1.1.1.1");
        expect(refused.statusCode).toBe(429);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);

        expect((await get("2.2.2.2")).statusCode).toBe(200);

        await app.close();
    });

    test("budgets an IPv6 prefix as one address, however many it uses", async () => {
        const app = await build();
        const get = (ip: string) =>
            app.inject({
                method: "GET",
                url: "/public",
                headers: { "cf-connecting-ip": ip },
            });

        // A fresh address inside one /64 for every request.
        for (let i = 0; i < 20; i++)
            expect(
                (await get(`2001:db8:1:2::${(i + 1).toString(16)}`)).statusCode,
            ).toBe(200);

        expect((await get("2001:db8:1:2:ffff::1")).statusCode).toBe(429);
        // The next /64 over is somebody else.
        expect((await get("2001:db8:1:3::1")).statusCode).toBe(200);

        await app.close();
    });
});

describe("the ceiling", () => {
    test("counts an address across routes, which no route's own limit can", async () => {
        config.security.rateLimit.max = 6;

        const app = await build();
        const headers = { "cf-connecting-ip": "1.1.1.1" };

        // Three on each route: far inside either tier, six in all.
        for (let i = 0; i < 3; i++) {
            expect(
                (await app.inject({ method: "GET", url: "/public", headers }))
                    .statusCode,
            ).toBe(200);
            expect((await guarded(app, "a")).statusCode).toBe(200);
        }

        const refused = await app.inject({
            method: "GET",
            url: "/public",
            headers,
        });
        expect(refused.statusCode).toBe(429);
        expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);

        await app.close();
    });

    test("refuses a caller with no session before the auth hook sees it", async () => {
        config.security.rateLimit.max = 3;

        const app = await build();

        for (let i = 0; i < 3; i++)
            expect((await guarded(app)).statusCode).toBe(401);

        // Otherwise an anonymous flood of a guarded route is only ever a 401.
        expect((await guarded(app)).statusCode).toBe(429);

        await app.close();
    });

    test("counts every address in an IPv6 prefix against one ceiling", async () => {
        config.security.rateLimit.max = 3;

        const app = await build();

        for (let i = 1; i <= 3; i++)
            expect(
                (await guarded(app, "a", `2001:db8:5:6::${i}`)).statusCode,
            ).toBe(200);

        expect((await guarded(app, "a", "2001:db8:5:6::99")).statusCode).toBe(
            429,
        );

        await app.close();
    });
});
