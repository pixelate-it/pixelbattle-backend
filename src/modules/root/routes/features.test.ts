import { afterEach, describe, expect, it } from "bun:test";
import Fastify from "fastify";
import { config } from "@core/config";
import { enabledFeatures, features } from "./features.route";

const { oauth2 } = config;
const original = {
    discord: oauth2.discord.bot.id,
    google: oauth2.google.id,
    twitch: oauth2.twitch.id,
    github: oauth2.github.id,
};

afterEach(() => {
    oauth2.discord.bot.id = original.discord;
    oauth2.google.id = original.google;
    oauth2.twitch.id = original.twitch;
    oauth2.github.id = original.github;
});

async function fetchFeatures() {
    const app = Fastify();
    app.route({ ...features, config: {} });
    await app.ready();

    return app.inject({ method: "GET", url: "/features" });
}

describe("GET /features", () => {
    it("lists moderation only for an active extension", () => {
        expect(enabledFeatures()).not.toContain("moderation.flagged");
        expect(enabledFeatures(true)).toEqual([
            ...enabledFeatures(),
            "moderation.flagged",
        ]);
    });

    it("lists exactly the login providers this deployment configured", async () => {
        oauth2.discord.bot.id = "discord-id";
        oauth2.github.id = "github-id";
        oauth2.google.id = "";
        oauth2.twitch.id = "";

        const response = await fetchFeatures();

        expect(response.statusCode).toBe(200);
        expect(response.json<{ features: string[] }>()).toEqual({
            features: ["auth.discord", "auth.github"],
        });
    });

    it("answers an empty list rather than nothing when none is configured", async () => {
        oauth2.discord.bot.id = "";
        oauth2.github.id = "";
        oauth2.google.id = "";
        oauth2.twitch.id = "";

        expect((await fetchFeatures()).json<{ features: string[] }>()).toEqual({
            features: [],
        });
    });

    it("is cacheable, since it is the same answer for every caller", async () => {
        const response = await fetchFeatures();

        expect(response.headers["cache-control"]).toBe("public, max-age=300");
    });
});
