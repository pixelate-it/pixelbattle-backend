import type { FastifyRequest } from "fastify";
import type { MongoUser } from "@modules/users/entity";

/**
 * The player a request is from, banned or not - for the few reads a banned
 * player is still owed: their own profile, stats and ban. Grants nothing:
 * every check of what a player may *do* reads `request.user`.
 *
 * A leaf of its own, not in `bindUser.ts`: `@core/rate-limit` needs it, and
 * that file is imported by every route, which must never pull a plugin in.
 */
export const selfOf = (request: FastifyRequest): MongoUser | null =>
    request.user ?? request.banned;
