import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type UserAuthKey } from "@modules/users";
import { AuthLoginError, NotVerifiedEmailError } from "../../errors";
import { generator, getIpAddress, snowflake } from "@utils";
import { accessTokenParameters, refreshTokenParameters } from "../../constants";
import { config } from "@core/config";
import { ApiError, apiErrorCode } from "@core/errors/api";

/**
 * What a provider's redirect back may carry. `code` is not required: a player
 * who declines comes back with `error` instead, and requiring `code` turned
 * that into a validation error rendered as raw JSON - see `handle`.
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
 * `handle` only covers the handler, and a crowd behind one NAT signing in at
 * once is exactly who meets the `auth` tier. The start routes
 * (`/auth/login/<provider>`) are navigated to as well and get it too, from
 * the auth plugin.
 */
export const callbackErrorHandler = (
    err: unknown,
    request: FastifyRequest,
    response: FastifyReply,
) => redirectLoginError(request, response, err, null);

export abstract class BaseOAuthHandler<
    T extends { id: string; email?: string },
> {
    protected request!: FastifyRequest;
    protected server!: FastifyInstance;

    abstract providerName: UserAuthKey;
    abstract authHelper: new () => {
        userId: string;
        getUserInfo(token: any): Promise<T>;
        postLoginAction?(token: any): Promise<void>;
    };

    abstract getOAuthToken: (request: FastifyRequest) => Promise<any>;
    abstract extractUserData: (userInfo: T) => {
        id: string;
        email?: string;
        username: string;
        verified?: boolean;
    };

    /**
     * The callback, answered with a redirect back to the frontend whichever
     * way it goes - see `redirectLoginError`. A player with an unverified
     * Discord email, or one who pressed "cancel", used to get a JSON body for
     * a page. What a hook throws first is `callbackErrorHandler`'s.
     */
    handle = async (request: FastifyRequest, response: FastifyReply) => {
        try {
            return await this.login(request, response);
        } catch (err) {
            return redirectLoginError(
                request,
                response,
                err,
                this.providerName,
            );
        }
    };

    private login = async (request: FastifyRequest, response: FastifyReply) => {
        this.request = request;
        this.server = request.server;

        /* No code is how a provider says the player declined - it sends
         * `error=access_denied` instead. */
        if (!(request.query as { code?: string }).code)
            throw new AuthLoginError();

        const token = await this.getOAuthToken(request).catch((err) => {
            this.server.log.error(
                { err, method: this.providerName },
                "auth.oauth_token_failed",
            );
            throw new AuthLoginError();
        });
        if (!token) throw new AuthLoginError();

        const helper = new this.authHelper();
        const userInfo = await helper.getUserInfo(token).catch((err) => {
            this.server.log.error(
                { err, method: this.providerName },
                "auth.oauth_userinfo_failed",
            );
            throw new AuthLoginError();
        });

        this.checkEmailVerification(userInfo);

        const { id, username } = this.extractUserData(userInfo);

        const user = await this.findUser(id);
        const requestedId = user?.id ?? BigInt(snowflake.generate());

        const resolved = await this.updateUser(requestedId, {
            id,
            username,
        });
        // A losing side of a first-login race concedes to whoever actually
        // won (see upsert's ConnectionRace) - sessions/JWTs must follow that
        // winner, not the id this request happened to generate.
        const userId = resolved?.id ?? requestedId;

        const refreshToken = generator.generateToken();
        const sid = snowflake.generate();

        await this.server.repository.sessions.createWithLimit({
            id: sid,
            token: refreshToken,
            userId,
            ip: getIpAddress(request),
            ua: request.headers["user-agent"] || "unknown",
        });

        const accessToken = this.server.jwt.sign(
            { sub: userId.toString(), sid: sid.toString() },
            // The same constant the cookie's own maxAge comes from.
            { expiresIn: config.security.jwt.accessTokenTtlMs / 1000 },
        );

        this.server.log.info(
            {
                id: userId.toString(),
                nickname: username,
                method: this.providerName,
                ip: getIpAddress(request),
            },
            "auth.login",
        );

        /* Best-effort, the same way this codebase treats every other call out
         * to Discord (see GameService's guild-scheduled-event mirror): a
         * failed guild auto-join is not a reason to fail the login itself,
         * and this was unwired until just now - so it had never had a chance
         * to take a real login down with it either. */
        /* Not awaited: the player is waiting on this redirect, and a guild
         * join that Discord answers slowly is nothing they asked for. */
        if (helper.postLoginAction) {
            void helper.postLoginAction(token).catch((err) => {
                this.server.log.error(
                    { err, method: this.providerName },
                    "auth.post_login_action_failed",
                );
            });
        }

        return response
            .cookie("access_token", accessToken, accessTokenParameters)
            .cookie("refresh_token", refreshToken, refreshTokenParameters)
            .redirect(config.frontend.href);
    };

    private async findUser(id: string) {
        return this.server.repository.users.findByConnection(
            this.providerName,
            id,
        );
    }

    private async updateUser(
        id: bigint,
        data: { id: string; username: string },
    ) {
        return this.server.repository.users.upsert(this.providerName, id, data);
    }

    /**
     * The default for a provider that does not override this: refuse only an
     * account the provider itself says is unverified.
     *
     * It used to require `extractUserData(...).email`, which the GitHub and
     * Twitch handlers never return - so every login through either was
     * refused with `NotVerifiedEmailError` from the day they were added.
     * Both declare `verified: true` instead, which is the provider's own
     * word this reads. Discord and Google override it with their stricter
     * checks.
     */
    protected checkEmailVerification = (userInfo: T): void => {
        if (this.extractUserData(userInfo).verified === false) {
            throw new NotVerifiedEmailError();
        }
    };
}
