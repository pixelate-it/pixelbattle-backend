import { NotAuthorizedError } from "../errors";
import type { RouteOptions } from "fastify";
import { createdAt, getIpAddress } from "@utils";
import { config } from "@core/config";
import { accessTokenParameters, refreshTokenParameters } from "../constants";
import { limit } from "@core/rate-limit";

export const refreshToken: RouteOptions = {
    method: "POST",
    url: "/refresh",
    schema: {},
    config: { rateLimit: limit("auth") },
    async handler(request, response) {
        /* Both refusals below are the same 401 to the client - deliberately,
         * since neither has anything to tell it that it can act on - but they
         * are entirely different problems to whoever is reading the log, and
         * until now they were indistinguishable there too.
         *
         * `AppFetch.doRefreshToken` clears the profile on exactly this status
         * and nothing else, so a 401 here is the one thing that logs a player
         * out. When that happens on one device and not another, the first
         * question is whether the cookie arrived at all - a storage or scope
         * problem - or whether it arrived and named a session that is gone.
         * Answering it took a database query per report; now it is one grep. */
        const token = request.cookies.refresh_token;
        if (!token) {
            request.log.warn(
                {
                    ip: getIpAddress(request),
                    ua: request.headers["user-agent"] ?? null,
                },
                "auth.refresh_no_cookie",
            );

            throw new NotAuthorizedError();
        }

        const session =
            await request.server.repository.sessions.findByToken(token);
        if (!session) {
            /* The cookie is here and its session is not: revoked by a logout,
             * reaped by `SessionCleanupService`, or pruned by
             * `createWithLimit`'s per-user cap. Never the token's value, hashed
             * or otherwise - it is a live bearer credential. */
            request.log.warn(
                {
                    ip: getIpAddress(request),
                    ua: request.headers["user-agent"] ?? null,
                },
                "auth.refresh_no_session",
            );

            throw new NotAuthorizedError();
        }

        /* A ceiling on the session's whole life, counted from the login.
         * Everything else here measures idle time - the cookie's 30 days and
         * the sweep both restart on every refresh - so a session in use, or a
         * copy of its refresh token in use by somebody else, never ended.
         * Deleted rather than only refused, so the sweep has nothing left to
         * find and a replay of the same cookie is `no_session` from now on. */
        const age = Date.now() - createdAt(session.id).getTime();
        if (age > config.security.jwt.sessionMaxAgeMs) {
            await request.server.repository.sessions.deleteOne({
                id: session.id,
            });

            request.log.info(
                {
                    session: session.id.toString(),
                    user: session.userId.toString(),
                    ip: getIpAddress(request),
                },
                "auth.refresh_session_too_old",
            );

            throw new NotAuthorizedError();
        }

        await request.server.repository.sessions.updateActivity(session.id);

        /* Signed and dated from the same constant the cookie's own lifetime
         * comes from, so the token and the cookie carrying it cannot disagree
         * about when it dies. */
        const expiresAt = Date.now() + config.security.jwt.accessTokenTtlMs;

        const accessToken = request.server.jwt.sign(
            { sub: session.userId.toString(), sid: session.id.toString() },
            { expiresIn: config.security.jwt.accessTokenTtlMs / 1000 },
        );

        /* 200 with a body rather than 204.
         *
         * This response's whole job is its two `Set-Cookie` headers, and a 204
         * is the one status where a body-less response carrying them is on the
         * least well-trodden path through a browser's fetch implementation -
         * WebKit in particular. That matters here because of a real report: on
         * iOS Chrome (WKWebView) the refresh visibly *succeeds* - the session
         * row's `lastUsed` advances, so the request reached the route and
         * returned - and the app is signed out moments later anyway, which is
         * what a dropped `access_token` looks like from the outside. On desktop
         * the same code keeps a session alive for days.
         *
         * Not a contract change: the client checks `response.ok`, which 200
         * satisfies exactly as 204 did. If this turns out not to be the cause,
         * it costs a few bytes per refresh and the reason it was ruled out is
         * recorded here.
         *
         * `expiresAt` rather than a bare `{ ok: true }`, which would only repeat
         * what the status line already said. The access token is `httpOnly`, so
         * the client cannot read its expiry and today finds out the only way
         * available - by being refused, then refreshing and retrying. An instant
         * lets it refresh *before* expiry and spend one request instead of
         * three, on exactly the wake-up path that is worst behaved.
         *
         * Absolute, not a `expiresIn` duration: this codebase already made that
         * argument for `EscalatingLockout.lockoutUntil` ("how much longer" is
         * stale by the time it is read) and sends `cooldown.until` the same way.
         * It does put the client's own clock in the loop, which `observeClock`
         * is a standing reminder is not to be trusted - so a client scheduling
         * off this should leave a margin and keep the 401-retry path as its
         * backstop, which it already has. */
        return response
            .cookie("access_token", accessToken, accessTokenParameters)
            .cookie("refresh_token", token, refreshTokenParameters)
            .code(200)
            .send({ expiresAt });
    },
};
