import type { RouteOptions } from "fastify";
import { MODE_MANIFESTS } from "@shared";
import { MODE_ORDER } from "@modules/modes";
import { limit } from "@core/rate-limit";

/**
 * Every mode this server can run, in the order they apply.
 *
 * The manifests are shared source (`@shared`), so a client built against the
 * same commit already has them - but clients and servers deploy separately,
 * and a server ahead of the panel knows modes the panel's bundle does not.
 * This is how the panel builds a form for a mode it has never heard of, and
 * how it names one on a season that predates its own build.
 *
 * Public and cacheable: a mode's rules are what players are supposed to read.
 */
export const modes: RouteOptions = {
    method: "GET",
    url: "/modes",
    config: { rateLimit: limit("cached") },
    async handler(_request, response) {
        return response
            .header("cache-control", "public, max-age=300")
            .send(MODE_ORDER.map((id) => MODE_MANIFESTS[id]));
    },
};
