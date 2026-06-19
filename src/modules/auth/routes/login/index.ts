import type { FastifyInstance } from "fastify";
import { discordCallback } from "./discord-callback.route";
import { githubCallback } from "./github-callback.route";
import { googleCallback } from "./google-callback.route";
import { twitchCallback } from "./twitch-callback.route";
import { config } from "@core/config";

export async function loginRoutes(app: FastifyInstance) {
    if (config.oauth2.discord.bot.id) app.route(discordCallback);
    if (config.oauth2.github.id) app.route(githubCallback);
    if (config.oauth2.google.id) app.route(googleCallback);
    if (config.oauth2.twitch.id) app.route(twitchCallback);
}

export { discordCallback, githubCallback, googleCallback, twitchCallback };
