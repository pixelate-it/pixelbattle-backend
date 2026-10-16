import type { FastifyRequest, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { TwitchAuthHelper } from "../../helpers/twitch.helper";
import {
    BaseOAuthHandler,
    CALLBACK_QUERYSTRING,
    callbackErrorHandler,
} from "./base-callback";
import type { TwitchUser } from "@types";
import { limit } from "@core/rate-limit";

export const twitchCallback: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { code?: string } }
> = {
    method: "GET",
    url: "/twitch/callback",
    schema: {
        querystring: CALLBACK_QUERYSTRING,
    },
    config: { rateLimit: limit("auth") },
    errorHandler: callbackErrorHandler,
    handler: new (class extends BaseOAuthHandler<TwitchUser> {
        providerName = "twitch" as const;
        authHelper = TwitchAuthHelper;

        getOAuthToken = async (request: FastifyRequest) => {
            const { token } =
                await request.server.twitchOauth2.getAccessTokenFromAuthorizationCodeFlow(
                    request,
                );
            return token;
        };

        extractUserData = (userInfo: TwitchUser) => {
            return {
                id: userInfo.id,
                username: userInfo.display_name || userInfo.login,
                verified: true,
            };
        };
    })().handle,
};
