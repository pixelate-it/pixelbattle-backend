import type { Token } from "@fastify/oauth2";
import { AuthHelper } from "./base.helper";
import type { TwitchUser } from "@types";
import { config } from "@core/config";

export class TwitchAuthHelper extends AuthHelper<TwitchUser> {
    protected readonly userInfoUrl = "https://api.twitch.tv/helix/users";

    protected username(user: TwitchUser): string {
        return user.display_name || user.login;
    }

    protected headers(token: Token) {
        return {
            ...super.headers(token),
            "Client-Id": config.oauth2.twitch.id,
        };
    }

    // Helix wraps the account in a one-element data array.
    protected account(data: unknown) {
        return (data as { data: TwitchUser[] }).data[0]!;
    }
}
