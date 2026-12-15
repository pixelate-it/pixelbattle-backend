import fp from "fastify-plugin";
import { fastifyOauth2, type OAuth2Namespace } from "@fastify/oauth2";
import { config } from "@core/config";
import { SessionCleanupService } from "./service";
import { isProd } from "./constants";
import {
    configuredProviders,
    loginPath,
    callbackPath,
    type OAuthProvider,
} from "./providers";
import { callbackErrorHandler } from "./routes/login/base-callback";
import { providers } from "./registration";

type OAuthDecorators = Record<`${OAuthProvider}Oauth2`, OAuth2Namespace>;

declare module "fastify" {
    interface FastifyInstance extends OAuthDecorators {}
}

export const oauth2 = fp(
    async function OAuth2(app) {
        /* The start routes are registered by `@fastify/oauth2`, which takes
         * no route options, and the browser navigates to them like it does to
         * a callback - so a 429 there was a JSON page too. */
        const enabled = configuredProviders();
        const startPath = (provider: OAuthProvider) =>
            "/auth" + loginPath(provider);
        const starts = new Set(enabled.map(startPath));
        app.addHook("onRoute", (route) => {
            if (starts.has(route.url) && !route.errorHandler)
                route.errorHandler = callbackErrorHandler;
        });

        for (const provider of enabled) {
            const { auth, scope } = providers[provider];
            const client = config.oauth2[provider];
            app.register(fastifyOauth2, {
                name: `${provider}Oauth2`,
                scope,
                credentials: { auth, client },
                cookie: { secure: isProd, sameSite: "lax" },
                hostPrefixedCookies: true,
                startRedirectPath: startPath(provider),
                callbackUri: new URL(
                    "/auth" + callbackPath(provider),
                    config.backend,
                ).href,
                ...(provider === "twitch" && {
                    tokenRequestParams: {
                        client_id: client.id,
                        client_secret: client.secret,
                    },
                }),
            });
        }

        // Postgres has no TTL index for `sessions` - this is the sweep that
        // replaces the one Mongo's `expireAfterSeconds` used to run on its
        // own. Lives here, not a plugin of its own, the same way BanService
        // lives in the `bans` plugin rather than a dedicated one.
        const sessionCleanup = SessionCleanupService.create(app);
        app.addHook("onClose", () => sessionCleanup.destroy());
    },
    { name: "oauth2", dependencies: ["repository"] },
);
