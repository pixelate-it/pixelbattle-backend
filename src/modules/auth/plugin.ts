import fp from "fastify-plugin";
import { fastifyOauth2, type OAuth2Namespace } from "@fastify/oauth2";
import { config } from "@core/config";
import { SessionCleanupService } from "./service";
import { isProd } from "./constants";
import { isProviderConfigured, OAUTH_PROVIDERS } from "./providers";
import { callbackErrorHandler } from "./routes/login/base-callback";

import {
    discordCallback,
    googleCallback,
    twitchCallback,
    githubCallback,
} from "./routes/login";

declare module "fastify" {
    interface FastifyInstance {
        discordOauth2: OAuth2Namespace;
        googleOauth2: OAuth2Namespace;
        twitchOauth2: OAuth2Namespace;
        githubOauth2: OAuth2Namespace;
    }
}

export const oauth2 = fp(
    async function OAuth2(app) {
        /* The start routes are registered by `@fastify/oauth2`, which takes
         * no route options, and the browser navigates to them like it does to
         * a callback - so a 429 there was a JSON page too. */
        const starts = new Set(
            OAUTH_PROVIDERS.map((provider) => `/auth/login/${provider}`),
        );
        app.addHook("onRoute", (route) => {
            if (starts.has(route.url) && !route.errorHandler)
                route.errorHandler = callbackErrorHandler;
        });

        if (isProviderConfigured("discord"))
            app.register(fastifyOauth2, {
                name: "discordOauth2",
                scope: ["identify", "guilds.join", "email"],
                credentials: {
                    auth: fastifyOauth2.DISCORD_CONFIGURATION,
                    client: {
                        id: config.oauth2.discord.bot.id,
                        secret: config.oauth2.discord.bot.secret,
                    },
                },
                cookie: {
                    secure: isProd,
                    sameSite: "lax",
                },
                hostPrefixedCookies: true,
                startRedirectPath: "/auth/login/discord",
                callbackUri: new URL(
                    "/auth/login" + discordCallback.url,
                    config.backend,
                ).href,
            });

        if (isProviderConfigured("google"))
            app.register(fastifyOauth2, {
                name: "googleOauth2",
                scope: ["profile", "email"],
                credentials: {
                    client: {
                        id: config.oauth2.google.id,
                        secret: config.oauth2.google.secret,
                    },
                    auth: fastifyOauth2.GOOGLE_CONFIGURATION,
                },
                cookie: {
                    secure: isProd,
                    sameSite: "lax",
                },
                hostPrefixedCookies: true,
                startRedirectPath: "/auth/login/google",
                callbackUri: new URL(
                    "/auth/login" + googleCallback.url,
                    config.backend,
                ).href,
            });

        if (isProviderConfigured("twitch"))
            app.register(fastifyOauth2, {
                name: "twitchOauth2",
                scope: ["user:read:email"],
                credentials: {
                    client: {
                        id: config.oauth2.twitch.id,
                        secret: config.oauth2.twitch.secret,
                    },
                    auth: fastifyOauth2.TWITCH_CONFIGURATION,
                },
                cookie: {
                    secure: isProd,
                    sameSite: "lax",
                },
                hostPrefixedCookies: true,
                startRedirectPath: "/auth/login/twitch",
                callbackUri: new URL(
                    "/auth/login" + twitchCallback.url,
                    config.backend,
                ).href,
                tokenRequestParams: {
                    client_id: config.oauth2.twitch.id,
                    client_secret: config.oauth2.twitch.secret,
                },
            });

        if (isProviderConfigured("github"))
            app.register(fastifyOauth2, {
                name: "githubOauth2",
                scope: ["user:email"],
                credentials: {
                    client: {
                        id: config.oauth2.github.id,
                        secret: config.oauth2.github.secret,
                    },
                    auth: fastifyOauth2.GITHUB_CONFIGURATION,
                },
                cookie: {
                    secure: isProd,
                    sameSite: "lax",
                },
                hostPrefixedCookies: true,
                startRedirectPath: "/auth/login/github",
                callbackUri: new URL(
                    "/auth/login" + githubCallback.url,
                    config.backend,
                ).href,
            });

        // Postgres has no TTL index for `sessions` - this is the sweep that
        // replaces the one Mongo's `expireAfterSeconds` used to run on its
        // own. Lives here, not a plugin of its own, the same way BanService
        // lives in the `bans` plugin rather than a dedicated one.
        const sessionCleanup = SessionCleanupService.create(app);
        app.addHook("onClose", () => sessionCleanup.destroy());
    },
    { name: "oauth2", dependencies: ["repository"] },
);
