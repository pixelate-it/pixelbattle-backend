import { timingSafeEqual } from "node:crypto";
import { config } from "@core/config";
import { metrics } from "@utils";
import type { RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";

/**
 * Compares against the configured token without letting the comparison itself
 * say how much of a guess was right. The length is not secret enough to be
 * worth padding for - `timingSafeEqual` refuses unequal lengths outright.
 */
function authorised(header: string | undefined) {
    const token = config.metrics.token;
    if (!token || !header?.startsWith("Bearer ")) return false;

    const given = Buffer.from(header.slice("Bearer ".length));
    const expected = Buffer.from(token);

    return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Prometheus scrape endpoint.
 *
 * Text exposition rather than JSON: it is scraped by anything without a client
 * library, it reads fine through `curl`, and it needs no dependency to
 * produce. What is served is not public - the online count and the anti-abuse
 * counters among it - so this route is only mounted when `METRICS_TOKEN` is
 * set (see `routes/index.ts`), and a request without it is answered 404 rather
 * than 401: an endpoint that is not there is not worth probing.
 */
export const metricsRoute: RouteOptions = {
    method: "GET",
    url: "/metrics",
    // Scraped every few seconds by one caller; the global limit is not for it.
    config: { rateLimit: limit("auth") },
    handler: (request, response) => {
        if (!authorised(request.headers.authorization))
            return response.code(404).send();

        return response
            .code(200)
            .type("text/plain; version=0.0.4; charset=utf-8")
            .send(metrics.render());
    },
};
