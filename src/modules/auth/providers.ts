import { config } from "@core/config";

/** Every OAuth2 provider this server knows how to log a player in through. */
export const OAUTH_PROVIDERS = [
    "discord",
    "google",
    "twitch",
    "github",
] as const;

export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

/**
 * Whether this deployment configured `provider` at all.
 *
 * The one test for it. The plugin, the callback routes and `GET /features`
 * all ask, and they must agree: a provider the client offers but the server
 * never registered is a login button that ends in a 404. Read at call time,
 * like the rest of `config`, so a test can switch a provider on and off.
 */
export function isProviderConfigured(provider: OAuthProvider): boolean {
    switch (provider) {
        case "discord":
            return !!config.oauth2.discord.bot.id;
        case "google":
            return !!config.oauth2.google.id;
        case "twitch":
            return !!config.oauth2.twitch.id;
        case "github":
            return !!config.oauth2.github.id;
    }
}

export const configuredProviders = (): OAuthProvider[] =>
    OAUTH_PROVIDERS.filter(isProviderConfigured);
