import { describe, expect, test } from "bun:test";
import { config } from "@core/config";

/**
 * The suite must not be able to reach Discord.
 *
 * Bun loads the project's `.env` into every script it runs, the test runner
 * included, so a test does not start from a blank environment - it starts from
 * the developer's real webhook URLs. `lifecycle.test.ts` drives real
 * `violation()` calls to prove the lockout escalates, and every run of the
 * suite used to post a lockout alert for 203.0.113.1 to the real channel.
 *
 * This is here rather than in a comment because the failure is invisible from
 * inside the suite: everything passes either way, and the only symptom is in
 * somebody else's Discord.
 */
describe("webhooks under the test runner", () => {
    test("are blank, whatever the environment says", () => {
        expect(config.webhook.security).toBe("");
        expect(config.webhook.moderation).toBe("");
    });

    test("which is what makes a send a no-op", async () => {
        const { DiscordWebhook } = await import("./discord");

        // Resolves rather than throwing or fetching - see send().
        await expect(
            new DiscordWebhook(config.webhook.security).send({ title: "x" }),
        ).resolves.toBeUndefined();
    });
});
