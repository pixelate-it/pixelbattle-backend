import type { FastifyInstance } from "fastify";
import { config } from "@core/config";
import { root } from "./root.route";
import { favicon } from "./favicon.route";
import { metricsRoute } from "./metrics.route";
import { features } from "./features.route";

export async function rootRoutes(app: FastifyInstance) {
    app.route(favicon);
    app.route(root);
    app.route(features);

    /* Not registered at all without a token, rather than registered and
     * refusing: there is no configuration of this deployment in which an
     * unauthenticated /metrics is wanted, and a route that does not exist
     * cannot be got wrong later. */
    if (config.metrics.token) app.route(metricsRoute);
}
