import type { FastifyInstance } from "fastify";
import { discordCallback } from "./discord-callback.route";
import { githubCallback } from "./github-callback.route";
import { googleCallback } from "./google-callback.route";
import { twitchCallback } from "./twitch-callback.route";
import { isProviderConfigured } from "../../providers";

export async function loginRoutes(app: FastifyInstance) {
    if (isProviderConfigured("discord")) app.route(discordCallback);
    if (isProviderConfigured("github")) app.route(githubCallback);
    if (isProviderConfigured("google")) app.route(googleCallback);
    if (isProviderConfigured("twitch")) app.route(twitchCallback);
}

export { discordCallback, githubCallback, googleCallback, twitchCallback };
