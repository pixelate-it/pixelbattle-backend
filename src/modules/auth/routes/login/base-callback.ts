import type { FastifyReply, FastifyRequest } from "fastify";
import type { OAuthProvider } from "../../providers";
import type { AuthHelper, SocialAccount } from "../../helpers";
import { AuthLoginError, NotVerifiedEmailError } from "../../errors";
import { generator, getIpAddress, snowflake } from "@utils";
import { accessTokenParameters, refreshTokenParameters } from "../../constants";
import { config } from "@core/config";
import { ApiError, apiErrorCode } from "@core/errors/api";

/**
 * What a provider's redirect back may carry. `code` is not required: a player
 * who declines comes back with `error` instead, and requiring `code` turned
 * that into a validation error rendered as raw JSON - see `login`.
 */
export const CALLBACK_QUERYSTRING = {
    type: "object",
    properties: {
        code: { type: "string" },
        state: { type: "string" },
        error: { type: "string" },
    },
    additionalProperties: false,
} as const;

/**
 * Sends the browser back to the frontend with `login_error` set to the code an
 * API error would carry, so the frontend can say it in words.
 *
 * The browser arrives at a callback by the provider's redirect, not by the
 * frontend's `fetch`, so whatever the response is *is* the page: a refusal
 * answered as JSON left the player staring at `{"statusCode":401,...}` on the
 * API's hostname.
 */
function redirectLoginError(
    request: FastifyRequest,
    response: FastifyReply,
    err: unknown,
    provider: string | null,
) {
    const code = err instanceof ApiError ? apiErrorCode(err) : "AuthLogin";

    /* This replaces the global error handler on these routes, and with it
     * the line that logs a 5xx - an ApiError one included. */
    const status = err instanceof ApiError ? (err.statusCode ?? 500) : 500;
    if (status >= 500)
        request.log.error(
            { err, method: provider ?? request.routeOptions.url },
            "auth.login_failed",
        );

    const target = new URL(config.frontend.href);
    target.searchParams.set("login_error", code);

    return response.redirect(target.href);
}

/**
 * The login routes' own `errorHandler`, for what is thrown before the
 * handler runs - a rate limit, the address-wide ceiling, a malformed query.
 * `loginHandler` only covers the handler, and a crowd behind one NAT signing in at
 * once is exactly who meets the `auth` tier. The start routes
 * (`/auth/login/<provider>`) are navigated to as well and get it too, from
 * the auth plugin.
 */
export const callbackErrorHandler = (
    err: unknown,
    request: FastifyRequest,
    response: FastifyReply,
) => redirectLoginError(request, response, err, null);

export function loginHandler(
    provider: OAuthProvider,
    Helper: new () => AuthHelper<SocialAccount>,
) {
    return async (request: FastifyRequest, response: FastifyReply) => {
        try {
            return await login(request, response, provider, new Helper());
        } catch (err) {
            return redirectLoginError(request, response, err, provider);
        }
    };
}

async function login(
    request: FastifyRequest,
    response: FastifyReply,
    provider: OAuthProvider,
    helper: AuthHelper<SocialAccount>,
) {
    const { server } = request;
    if (!(request.query as { code?: string }).code) throw new AuthLoginError();

    const { token } = await server[`${provider}Oauth2`]
        .getAccessTokenFromAuthorizationCodeFlow(request)
        .catch((err) => {
            request.log.error(
                { err, method: provider },
                "auth.oauth_token_failed",
            );
            throw new AuthLoginError();
        });
    if (!token) throw new AuthLoginError();

    const { id, username } = await helper.profile(token).catch((err) => {
        if (err instanceof NotVerifiedEmailError) throw err;
        request.log.error(
            { err, method: provider },
            "auth.oauth_userinfo_failed",
        );
        throw new AuthLoginError();
    });

    const { users, sessions } = server.repository;
    const user = await users.findByConnection(provider, id);
    const requestedId = user?.id ?? BigInt(snowflake.generate());
    const resolved = await users.upsert(provider, requestedId, {
        id,
        username,
    });
    // A losing side of a first-login race concedes to whoever actually
    // won (see upsert's ConnectionRace) - sessions/JWTs must follow that
    // winner, not the id this request happened to generate.
    const userId = resolved?.id ?? requestedId;

    const refreshToken = generator.generateToken();
    const sid = snowflake.generate();

    const ip = getIpAddress(request);
    await sessions.createWithLimit({
        id: sid,
        token: refreshToken,
        userId,
        ip,
        ua: request.headers["user-agent"] || "unknown",
    });

    const accessToken = server.jwt.sign(
        { sub: userId.toString(), sid: sid.toString() },
        // The same constant the cookie's own maxAge comes from.
        { expiresIn: config.security.jwt.accessTokenTtlMs / 1000 },
    );

    server.log.info(
        {
            id: userId.toString(),
            nickname: username,
            method: provider,
            ip,
        },
        "auth.login",
    );

    // Guild membership is best-effort. Never hold the redirect open for Discord.
    if (helper.postLoginAction) {
        void helper.postLoginAction(token, id).catch((err) => {
            server.log.error(
                { err, method: provider },
                "auth.post_login_action_failed",
            );
        });
    }

    return response
        .cookie("access_token", accessToken, accessTokenParameters)
        .cookie("refresh_token", refreshToken, refreshTokenParameters)
        .redirect(config.frontend.href);
}
