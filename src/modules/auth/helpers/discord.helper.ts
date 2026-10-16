import type { Token } from "@fastify/oauth2";
import { AuthHelper, PROVIDER_TIMEOUT_MS } from "./base.helper";
import type { DiscordUser } from "@types";
import { config } from "@core/config";

export class DiscordAuthHelper extends AuthHelper<DiscordUser> {
    protected API_URL = "https://discord.com/api";

    protected getUserInfoEndpoint(): string {
        return "/users/@me";
    }

    protected getAuthHeaders(token: Token): Record<string, string> {
        return {
            "Content-Type": "application/json",
            Authorization: `${token.token_type} ${token.access_token}`,
        };
    }

    // Named to match BaseOAuthHandler's `postLoginAction?` - a differently
    // named method here is structurally optional too, so it silently never
    // ran instead of failing to compile.
    async postLoginAction({ access_token }: Token) {
        // void, matching BaseOAuthHandler's `postLoginAction?` - now that the
        // name lines up, its return type is actually held to that interface.
        const response = await fetch(
            `${this.API_URL}/guilds/${config.oauth2.discord.guildId}/members/${this.userId}`,
            {
                method: "PUT",
                body: JSON.stringify({ access_token }),
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bot ${config.oauth2.discord.bot.token}`,
                },
                signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
            },
        );

        /* Thrown so the caller's log says so - a 429 or a revoked bot token
         * used to be dropped without a word. */
        if (!response.ok)
            throw new Error(`guild join failed with status ${response.status}`);
    }
}
