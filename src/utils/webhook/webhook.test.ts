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

describe("sanitize", () => {
    test("neutralizes a backtick so it cannot close an embed field's code span", async () => {
        const { sanitize } = await import("./discord");

        // A username like this used to break out of `Ник: \`${username}\``
        // and render the rest as live Markdown - a link, bold text, a fake
        // field - inside the moderation channel.
        const hostile = "evil` [click here](https://phish.example)";

        expect(sanitize(hostile)).not.toContain("`");
        expect(sanitize(hostile)).toBe(
            "evil' [click here](https://phish.example)",
        );
    });

    test("strips control characters, including a raw newline", async () => {
        const { sanitize } = await import("./discord");

        expect(sanitize("a\nb\tc")).toBe("a b c");
    });

    test("leaves ordinary text untouched", async () => {
        const { sanitize } = await import("./discord");

        expect(sanitize("Bob_the-Builder.42")).toBe("Bob_the-Builder.42");
    });
});

describe("DiscordWebhook.send", () => {
    test("scrubs every embed field before it reaches fetch", async () => {
        const { DiscordWebhook } = await import("./discord");

        const originalFetch = globalThis.fetch;
        let sentBody: string | undefined;
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            sentBody = init?.body as string;
            return new Response(null, { status: 204 });
        }) as typeof fetch;

        try {
            await new DiscordWebhook("https://discord.test/webhook").send({
                title: "t`itle",
                description: "d`esc",
                fields: [{ name: "n`ame", value: "v`alue" }],
            });
        } finally {
            globalThis.fetch = originalFetch;
        }

        expect(sentBody).toBeDefined();
        expect(sentBody).not.toContain("`");
    });
});
