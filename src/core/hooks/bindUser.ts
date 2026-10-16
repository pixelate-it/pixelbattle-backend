import fp from "fastify-plugin";
import type { FastifyRequest } from "fastify";
import { getIpAddress } from "@utils";
import type { MongoUser } from "@modules/users/entity";

type jwt = {
    sub: string;
    sid: string;
};

declare module "fastify" {
    interface FastifyRequest {
        /* `user` is declared where @fastify/jwt takes it from - see the
         * FastifyJWT augmentation in core/app/plugins.ts. Declaring it here
         * too was a second, disagreeing definition of the same property.
         *
         * Null until a token actually verifies - @fastify/jwt decorates the
         * request (as `auth`, see the plugin's decoratorName) with null, and
         * the hook below swallows every verification failure, so a request
         * with no cookie, an expired one or a forged one arrives here with
         * this still null and `user` with it.
         *
         * Typed non-null once, which is how `request.auth.sid` came to be
         * written without a guard: a socket whose token had expired by the
         * time it connected then threw a TypeError out of the pixel handler
         * on every placement. */
        auth: jwt | null;

        /* The player behind a live session who is banned, whom `user` leaves
         * null like any other refusal. Kept so the two places that have to
         * tell "banned" from "signed out" can: `authRequired` refuses with
         * `TokenBanned` rather than a 401 the client answers by refreshing a
         * token that is fine, and `GET /users/me` still returns the profile,
         * whose `banned` is the only way the client learns of the ban at all. */
        banned: MongoUser | null;
    }
}

/**
 * The player a request is from, banned or not - for the few reads a banned
 * player is still owed: their own profile, stats and ban. Grants nothing:
 * every check of what a player may *do* reads `request.user`.
 */
export const selfOf = (request: FastifyRequest): MongoUser | null =>
    request.user ?? request.banned;

export const bindUser = fp(
    async function bindUser(app) {
        app.decorateRequest("user", null);
        app.decorateRequest("banned", null);

        app.addHook("preHandler", async (request) => {
            /**
             * Why an unauthenticated request stayed that way, logged only when
             * a token was actually presented.
             *
             * An anonymous visitor has no cookie and is not interesting - the
             * canvas is public and most traffic here is exactly that, so
             * logging it would be one line per request for no information. A
             * request that *carried* an `access_token` and still resolved to
             * nobody is the opposite: something was wrong with a credential
             * somebody's browser thought was good, and there was previously no
             * way to tell which of six reasons it was.
             *
             * Absence is still readable, precisely because this stays quiet for
             * it: a 401 from an authenticated route with no line here means the
             * cookie never arrived. That is the distinction this exists to
             * draw - see the note on `/auth/refresh`'s own two refusals.
             */
            const reject = (reason: string, extra: object = {}) => {
                if (!request.cookies.access_token) return;

                request.log.warn(
                    {
                        reason,
                        ...extra,
                        url: request.url,
                        ip: getIpAddress(request),
                        ua: request.headers["user-agent"] ?? null,
                    },
                    "auth.token_rejected",
                );
            };

            let payload: jwt;
            try {
                payload = await request.jwtVerify<jwt>();
            } catch (e) {
                // Missing, expired or forged token: not an error, just an
                // unauthenticated request.
                //
                // The code, never the message or the token: @fastify/jwt's
                // codes (FAST_JWT_EXPIRED and friends) say which of those it
                // was, which is the whole question, and carry nothing of the
                // credential with them.
                reject("verify_failed", {
                    code: (e as { code?: string })?.code ?? null,
                });

                return;
            }

            /* `jwtVerify<jwt>()` only proves the signature - it casts the
             * decoded payload to `jwt`, it does not check the payload
             * actually has these fields. A validly-signed token missing
             * either (an old format, a future signing change) reads as
             * unauthenticated rather than throwing `BigInt(undefined)` out
             * of a preHandler hook, which is the exact TypeError-from-a-
             * typed-non-null-field bug `request.auth.sid` already had once
             * in pixel.op.ts (see the doc comment on `auth` above). */
            if (!payload.sub || !payload.sid) {
                reject("payload_incomplete");
                return;
            }

            /* Deliberately not inside the try above: a DB failure looking up
             * this token's session/user is a real infrastructure problem and
             * must surface as one (a 500), not be swallowed the same way an
             * invalid token is - that would read as every authenticated
             * route mass-logging-out instead of the outage it actually is. */
            const id = BigInt(payload.sub);
            const [session, user] = await Promise.all([
                request.server.repository.sessions.findById(
                    BigInt(payload.sid),
                ),
                request.server.repository.users.findById(id),
            ]);

            /* Session liveness + ban, re-checked on every request rather than
             * trusted from the JWT alone - the same pair pixel.op.ts's
             * authorize() already checks for the WebSocket path, now shared
             * by HTTP so a revoked session (logout) or a ban stops a request
             * here instead of only at the WS boundary. A token naming a
             * session that no longer exists, or one belonging to someone
             * else, is treated the same as no token at all. */
            if (!session) {
                /* The session behind a validly-signed token is gone: a logout,
                 * `SessionCleanupService`'s reaper, or `createWithLimit`'s
                 * per-user cap pruning it. Indistinguishable from an expired
                 * token to the client, very much not to us. */
                reject("session_missing");
                return;
            }

            if (session.userId !== id) {
                reject("session_mismatch");
                return;
            }

            if (!user) {
                reject("user_missing");
                return;
            }

            if (user.banned) {
                reject("user_banned");
                request.banned = user;
                return;
            }

            request.user = user;
        });
    },
    {
        name: "bindUser",
        dependencies: ["plugins", "repository"],
    },
);
