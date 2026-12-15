import { NotVerifiedEmailError } from "../errors";
import type { Token } from "@fastify/oauth2";
import { AuthHelper, PROVIDER_TIMEOUT_MS } from "./base.helper";
import type { DiscordUser } from "@types";
import { config } from "@core/config";

const API_URL = "https://discord.com/api";

export class DiscordAuthHelper extends AuthHelper<DiscordUser> {
    protected readonly userInfoUrl = `${API_URL}/users/@me`;

    protected username(user: DiscordUser): string {
        if (!user.email || !user.verified) throw new NotVerifiedEmailError();
        return user.username;
    }

    async postLoginAction({ access_token }: Token, userId: string) {
        const { guild } = config.discord;
        if (!guild) return;

        const response = await fetch(
            `${API_URL}/guilds/${guild.id}/members/${userId}`,
            {
                method: "PUT",
                body: JSON.stringify({ access_token }),
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bot ${guild.token}`,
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
