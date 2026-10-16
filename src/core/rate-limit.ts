import type { FastifyRequest } from "fastify";
import type { RateLimitOptions } from "@fastify/rate-limit";
import { getClientKey, metrics } from "@utils";
import { selfOf } from "@core/hooks/self";

/**
 * Every HTTP rate limit in the app, as a short list of named tiers.
 *
 * A route says what *kind* of route it is - `limit("read")` - and never a
 * number. The numbers used to be written out per route, and they were chosen
 * one route at a time: `3` per second on one read, `5` per second on the next,
 * `2` per three seconds on a third, with nothing to say why. That is how a
 * cheap, cached response came to be limited harder than an endpoint that
 * replays a recording. A tier has to be defended once, here, and a route only
 * has to be put in the right one.
 *
 * Three rules the tiers follow:
 *
 * **What the key is decides how tight the limit can be.** An address is a
 * household - or a school, or a whole carrier-grade NAT - and everyone behind
 * it draws on one budget. So anything keyed by IP is sized for a crowd, and a
 * tier only gets to be tight once it is keyed by the *account*. Every route
 * that requires a signed-in player is keyed by user id, which is also the
 * only key that stops one person spreading a script across addresses.
 *
 * **One window per tier, sized to the thing it protects.** A reads window is
 * ten seconds because a page load fires a burst and then goes quiet; a
 * mutation's is longer because it is rare and its cost is not the request but
 * what it changes.
 *
 * **A limit here is not the only limit.** `RATE_LIMIT_*` is a ceiling over a
 * whole address across every route (see `app/rate-limit.ts`), because a per-route
 * counter has no idea what the same caller did on the route next door. And
 * the domain has its own limits where they matter more than a request count -
 * the cooldown, the tag-disband wait, the lockout. These are the coarse layer
 * under those, not a substitute for them.
 */

type Key = "ip" | "user";

interface Tier {
    max: number;
    timeWindow: string;
    key: Key;
}

const TIERS = {
    /**
     * Served from memory or from a cache that is already built: the live game,
     * the canvas' image, the tag list, the heat map. No query, no encode, so
     * the only cost is the request itself and a crowd is the expected caller -
     * the heat map alone is polled every 2s by everyone watching it, and the
     * canvas image is fetched by every visitor on load.
     */
    cached: { max: 60, timeWindow: "10s", key: "ip" },

    /**
     * A database read behind a public route: a profile, a tag, a season's
     * standings. One page load fires a handful together; the window is wide
     * enough to take that and a second page opened beside it.
     */
    read: { max: 30, timeWindow: "10s", key: "ip" },

    /**
     * A read that costs real work per call: a seek into a recording, a search
     * over every username. The frontend throttles the scrubber to a request
     * per 600ms, which is what this is sized to allow - anything above it is
     * a client that is not the frontend.
     */
    heavy: { max: 20, timeWindow: "10s", key: "ip" },

    /**
     * Anything that takes a credential: login callbacks, refresh, logout, the
     * bearer-token metrics scrape. Per address, and generous on purpose - a
     * refresh that gets a 429 reads to the client as its session being over,
     * and everything behind one NAT refreshes together whenever the network
     * comes back. The requests are cheap and refuse anything without a valid
     * token, so this bounds noise; brute force is what the token's entropy
     * is for.
     */
    auth: { max: 30, timeWindow: "1m", key: "ip" },

    /**
     * An ordinary change a player makes to their own things: editing a
     * profile, joining or leaving a tag, withdrawing a request. Per user, and
     * nobody legitimately does more than a few of these in half a minute.
     */
    write: { max: 10, timeWindow: "30s", key: "user" },

    /**
     * Working through a queue that belongs to the caller: a tag owner
     * accepting applicants or removing members. Bulk by nature, so it gets a
     * wider budget than `write` - clearing twenty requests after a raid is
     * ordinary, not abuse.
     */
    manage: { max: 30, timeWindow: "30s", key: "user" },

    /**
     * A change that is rare, deliberate and costly to repeat: founding,
     * transferring or disbanding a tag. Deliberately the tightest tier; the
     * name-squatting and churn it guards against are also bounded by the
     * domain (one live tag per founder, the disband cooldown), so this only
     * has to make scripting many of them slow.
     */
    sensitive: { max: 5, timeWindow: "5m", key: "user" },

    /**
     * Moderator and admin routes. The caller is already authenticated and
     * role-gated, so this is not about fairness or abuse - it is a brake on a
     * compromised account or a runaway script, and it is loose enough that a
     * person working through a queue by hand never sees it.
     */
    staff: { max: 30, timeWindow: "10s", key: "user" },

    /**
     * Staff routes whose cost is out of proportion to the request: a
     * rollback replays the recording, and expanding the canvas rewrites it.
     * Both serialise on the canvas' lock anyway, so more requests do not go
     * faster - they queue. Roomy for a *preview*, though: the rollback form
     * asks for a count whenever its window changes, and a refused preview
     * leaves a moderator looking at a number that never arrives.
     */
    destructive: { max: 20, timeWindow: "1m", key: "user" },
} as const satisfies Record<string, Tier>;

export type RateLimitTier = keyof typeof TIERS;

/**
 * The account a request is from, falling back to its address.
 *
 * The fallback is for a route that is *meant* to work signed out and still
 * wants a per-account tier - none does today. It is not a way to be lenient:
 * an unauthenticated request never reaches a `user`-keyed limiter on a route
 * that requires a player, because the auth hook refuses it first (see `limit`).
 */
const userKey = (request: FastifyRequest) => {
    /* A banned player too: the reads they are still owed (`GET /bans/:id`)
     * sit on user-keyed tiers, and keyed by address they would spend the
     * budget of everybody behind it. */
    const self = selfOf(request);

    return self ? `user:${self.id}` : `ip:${getClientKey(request)}`;
};

/**
 * The `config.rateLimit` for a route in this tier.
 *
 * A `user`-keyed tier runs in `preHandler`, not the plugin's default
 * `preParsing`: the account is only known once `bindUser` has run, and that is
 * a `preHandler` hook. Route-level hooks run after the instance's own, so it
 * also runs after `authRequired` and `minUserRole` - which is the right order,
 * since a caller that is refused there should not spend a player's budget.
 * What stands between that caller and the server is the address-wide ceiling
 * in `app/rate-limit.ts`, which runs before any of it.
 */
export function limit(tier: RateLimitTier): RateLimitOptions {
    const { max, timeWindow, key } = TIERS[tier];

    const options: RateLimitOptions = {
        max,
        timeWindow,
        ...(key === "user"
            ? { hook: "preHandler" as const, keyGenerator: userKey }
            : {}),
        /* The tier is the label, and it is a closed set - never the route or
         * the address, either of which would make the registry grow with the
         * traffic it is watching. */
        onExceeded: () => metrics.http.rateLimited.inc(tier),
    };

    tiers.set(options, tier);
    return options;
}

/* Which tier a route's `config.rateLimit` came from, for `addressLimit`. By
 * identity rather than a marker on the object: the object is handed to
 * `@fastify/rate-limit` as it is, and a field it does not know would travel
 * into its options with it. */
const tiers = new WeakMap<object, RateLimitTier>();

/**
 * The second, per-address budget a `user`-keyed tier carries, or null for a
 * tier already keyed by address.
 *
 * A per-account limit alone scales with accounts, and an account costs a
 * login: ten of them from one address got ten budgets on every write route,
 * held back only by the address-wide ceiling - which is sized for a crowd
 * behind carrier-grade NAT, and so is no brake on one route at all. This
 * holds one address to `factor` times what one account may spend on the
 * route. Several times, not once: an address is a household or a school, and
 * a few people behind it using the same feature in the same half-minute is
 * ordinary. The tier's own per-account limit still applies to each of them.
 *
 * Takes the route's `config.rateLimit` as it was declared - anything not made
 * by `limit()` gets nothing, since this cannot know what it was meant as.
 */
export function addressLimit(
    rateLimit: unknown,
    factor: number,
): { tier: RateLimitTier; max: number; timeWindow: string } | null {
    if (typeof rateLimit !== "object" || rateLimit === null) return null;

    const tier = tiers.get(rateLimit);
    if (!tier) return null;

    const { max, timeWindow, key } = TIERS[tier];
    if (key !== "user") return null;

    return { tier, max: Math.max(max, Math.ceil(max * factor)), timeWindow };
}
