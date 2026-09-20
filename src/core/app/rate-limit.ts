import fp from "fastify-plugin";
import fastifyRateLimit from "@fastify/rate-limit";
import { getIpAddress, metrics } from "@utils";
import { RateLimitError } from "@core/errors/api";
import { config } from "@core/config";
import { limit } from "@core/rate-limit";

/**
 * The limiter, as a plugin of its own.
 *
 * What a route asks for - a tier, through `limit()` - lives in
 * `@core/rate-limit`, which imports no Fastify plugin and so is safe for every
 * route file to reach. This is the other half: the registration those
 * `config.rateLimit` blocks are read by. It has to be registered *before*
 * `routes`, because `@fastify/rate-limit` attaches its hooks from an `onRoute`
 * listener and can only see routes declared after it.
 */
export const rateLimit = fp(
    async function rateLimit(app) {
        /* What a route gets when it names no tier. Every route is meant to
         * (`architecture.test.ts` checks), so this is a floor under a mistake
         * rather than a policy - and it is the same `read` tier a mistake is
         * most likely to have been meant for. */
        await app.register(fastifyRateLimit, {
            ...limit("read"),
            keyGenerator: (request) => getIpAddress(request),
            hook: "preParsing",
            global: true,
            errorResponseBuilder(_request, context) {
                return new RateLimitError(context.after);
            },
        });

        /* The ceiling over an address, across every route.
         *
         * A route's own limit *replaces* the plugin's global one rather than
         * stacking with it - and the plugin marks a request as limited once
         * the first limiter has run, so a second one on the same request is
         * skipped too. So a per-route counter cannot see what the same caller
         * did on the route next door: an address could spend every tier's
         * budget on every route at once, and nothing would notice. This is
         * the one counter that does, run by hand through `createRateLimit`
         * (which does not set that mark) on `onRequest`, ahead of the auth
         * hooks - which is also what covers a caller with no session
         * hammering a route that would 401 it before its own limiter ran.
         *
         * It is a backstop for cost, not a fairness limit, and sized as one:
         * an address is often a whole network, and a legitimate client makes
         * a few dozen requests a minute. */
        const ceiling = app.createRateLimit({
            max: config.security.rateLimit.max,
            timeWindow: config.security.rateLimit.windowMs,
            keyGenerator: (request) => getIpAddress(request),
        });

        app.addHook("onRequest", async (request, reply) => {
            const result = await ceiling(request);

            if (result.isAllowed || !result.isExceeded) return;

            metrics.http.rateLimited.inc("ceiling");
            reply.header("retry-after", result.ttlInSeconds);

            const seconds = result.ttlInSeconds;
            throw new RateLimitError(
                `${seconds} ${seconds === 1 ? "second" : "seconds"}`,
            );
        });
    },
    { name: "ratelimit", dependencies: [] },
);
