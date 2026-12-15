import type { RouteOptions } from "fastify";
import { configuredProviders, type OAuthProvider } from "@modules/auth";
import { limit } from "@core/rate-limit";

/**
 * Something this deployment may or may not offer, named for the client.
 *
 * A closed set, written out here: the client switches UI on these names, so
 * one that appears or changes spelling is a contract change, not a detail.
 */
export type Feature = "moderation.flagged" | `auth.${OAuthProvider}`;

/**
 * What this deployment has switched on.
 *
 * Built from the same checks that decide what gets registered, never from a
 * list of its own - a feature listed here and not mounted is a button that
 * ends in a 404, and that is the one thing this endpoint exists to prevent.
 */
export function enabledFeatures(flagged = false): Feature[] {
    const result: Feature[] = configuredProviders().map(
        (provider) => `auth.${provider}` as const,
    );
    if (flagged) result.push("moderation.flagged");
    return result;
}

/**
 * The server's switches, for the client to shape its UI by.
 *
 * Per deployment and fixed for the life of the process, so it is the same
 * answer for every caller and safe to cache publicly. Nothing per player goes
 * in here: that would make it uncacheable, and it belongs on the player's own
 * response anyway. Only for showing and hiding - a feature that is off is off
 * because its routes were never registered, not because this said so.
 */
export const features: RouteOptions = {
    method: "GET",
    url: "/features",
    config: { rateLimit: limit("cached") },
    async handler(_request, response) {
        return response
            .header("cache-control", "public, max-age=300")
            .send({ features: enabledFeatures(!!_request.server.anticheat) });
    },
};
