import type { FastifyRequest, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { GithubAuthHelper } from "../../helpers/github.helper";
import { BaseOAuthHandler } from "./base-callback";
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
