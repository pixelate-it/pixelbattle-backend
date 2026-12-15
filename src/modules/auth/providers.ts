import { config } from "@core/config";

export type OAuthProvider = keyof typeof config.oauth2;
export const OAUTH_PROVIDERS = Object.keys(config.oauth2) as OAuthProvider[];

/**
 * Whether this deployment configured `provider` at all.
 *
 * The one test for it. The plugin, the callback routes and `GET /features`
 * all ask, and they must agree: a provider the client offers but the server
 * never registered is a login button that ends in a 404. Read at call time,
 * like the rest of `config`, so a test can switch a provider on and off.
 */
export function isProviderConfigured(provider: OAuthProvider): boolean {
    const { id, secret } = config.oauth2[provider];
    return !!id.trim() && !!secret.trim();
}

export const configuredProviders = (): OAuthProvider[] =>
    OAUTH_PROVIDERS.filter(isProviderConfigured);

export const loginPath = (provider: OAuthProvider) => `/login/${provider}`;
export const callbackPath = (provider: OAuthProvider) =>
    `${loginPath(provider)}/callback`;
