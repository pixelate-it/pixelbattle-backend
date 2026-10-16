import type { FastifyRequest, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { GoogleAuthHelper } from "../../helpers/google.helper";
import { NotVerifiedEmailError } from "../../errors";
import {
    BaseOAuthHandler,
    CALLBACK_QUERYSTRING,
    callbackErrorHandler,
} from "./base-callback";
import type { GoogleUser } from "@types";
import { limit } from "@core/rate-limit";

export const googleCallback: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { code?: string } }
> = {
    method: "GET",
    url: "/google/callback",
    schema: {
        querystring: CALLBACK_QUERYSTRING,
    },
    config: { rateLimit: limit("auth") },
    errorHandler: callbackErrorHandler,
    handler: new (class extends BaseOAuthHandler<GoogleUser> {
        providerName = "google" as const;
        authHelper = GoogleAuthHelper;

        getOAuthToken = async (request: FastifyRequest) => {
            const { token } =
                await request.server.googleOauth2.getAccessTokenFromAuthorizationCodeFlow(
                    request,
                );
            return token;
        };

        extractUserData = (userInfo: GoogleUser) => {
            const correctedName =
                userInfo.name?.split(" ")[0] ||
                userInfo.email?.split("@")[0] ||
                "user";
            return {
                id: userInfo.id,
                username: correctedName,
                verified: userInfo.verified_email,
            };
        };

        protected checkEmailVerification = (userInfo: GoogleUser): void => {
            if (!userInfo.email || !userInfo.verified_email) {
                throw new NotVerifiedEmailError();
            }
        };
    })().handle,
};
