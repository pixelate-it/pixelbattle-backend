import type { FastifyRequest, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { DiscordAuthHelper } from "../../helpers/discord.helper";
import { BaseOAuthHandler } from "./base-callback";
import { NotVerifiedEmailError } from "../../errors";
import type { DiscordUser } from "@types";
import { limit } from "@core/rate-limit";

export const discordCallback: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { code: string } }
> = {
    method: "GET",
    url: "/discord/callback",
    schema: {
        querystring: {
            type: "object",
            properties: {
                code: { type: "string" },
                state: { type: "string" },
            },
            required: ["code", "state"],
            additionalProperties: false,
        },
    },
    config: { rateLimit: limit("auth") },
    handler: new (class extends BaseOAuthHandler<DiscordUser> {
        providerName = "discord" as const;
        authHelper = DiscordAuthHelper;

        getOAuthToken = async (request: FastifyRequest) => {
            const { token } =
                await request.server.discordOauth2.getAccessTokenFromAuthorizationCodeFlow(
                    request,
                );
            return token;
        };

        extractUserData = (userInfo: DiscordUser) => {
            return {
                id: userInfo.id,
                username: userInfo.username,
                verified: userInfo.verified,
            };
        };

        protected checkEmailVerification = (userInfo: DiscordUser): void => {
            if (!userInfo.email || !userInfo.verified) {
                throw new NotVerifiedEmailError();
            }
        };
    })().handle,
};
