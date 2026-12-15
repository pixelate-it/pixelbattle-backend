import { fastifyOauth2 } from "@fastify/oauth2";
import { config } from "@core/config";
import {
    DiscordAuthHelper,
    GoogleAuthHelper,
    GithubAuthHelper,
    TwitchAuthHelper,
} from "./helpers";

export const providers = {
    discord: {
        helper: DiscordAuthHelper,
        auth: fastifyOauth2.DISCORD_CONFIGURATION,
        get scope() {
            return config.discord.guild
                ? ["identify", "guilds.join", "email"]
                : ["identify", "email"];
        },
    },
    google: {
        helper: GoogleAuthHelper,
        auth: fastifyOauth2.GOOGLE_CONFIGURATION,
        scope: ["profile", "email"],
    },
    twitch: {
        helper: TwitchAuthHelper,
        auth: fastifyOauth2.TWITCH_CONFIGURATION,
        scope: ["user:read:email"],
    },
    github: {
        helper: GithubAuthHelper,
        auth: fastifyOauth2.GITHUB_CONFIGURATION,
        scope: ["user:email"],
    },
};
