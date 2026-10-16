import type { FastifyRequest, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { GithubAuthHelper } from "../../helpers/github.helper";
import {
    BaseOAuthHandler,
    CALLBACK_QUERYSTRING,
    callbackErrorHandler,
} from "./base-callback";
import type { GithubUser } from "@types";
import { limit } from "@core/rate-limit";

export const githubCallback: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse
> = {
    method: "GET",
    url: "/github/callback",
    schema: {
        querystring: CALLBACK_QUERYSTRING,
    },
    config: { rateLimit: limit("auth") },
    errorHandler: callbackErrorHandler,
    handler: new //@ts-ignore
    (class extends BaseOAuthHandler<GithubUser> {
        providerName = "github" as const;
        authHelper = GithubAuthHelper;

        getOAuthToken = async (request: FastifyRequest) => {
            const { token } =
                await request.server.githubOauth2.getAccessTokenFromAuthorizationCodeFlow(
                    request,
                );
            return token;
        };

        extractUserData = (userInfo: GithubUser) => {
            return {
                id: String(userInfo.id),
                username: userInfo.name || userInfo.login,
                verified: true,
            };
        };
    })().handle,
};
