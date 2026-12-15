import type { RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";
import { providers } from "../../registration";
import { callbackPath, type OAuthProvider } from "../../providers";
import {
    CALLBACK_QUERYSTRING,
    callbackErrorHandler,
    loginHandler,
} from "./base-callback";

export function callbackRoute(provider: OAuthProvider): RouteOptions {
    return {
        method: "GET",
        url: callbackPath(provider),
        schema: { querystring: CALLBACK_QUERYSTRING },
        config: { rateLimit: limit("auth") },
        errorHandler: callbackErrorHandler,
        handler: loginHandler(provider, providers[provider].helper),
    };
}
