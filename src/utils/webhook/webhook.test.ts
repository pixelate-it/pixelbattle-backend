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
        const { DiscordWebhook, safe } = await import("./discord");

        // Resolves rather than throwing or fetching - see send().
        await expect(
            new DiscordWebhook(config.webhook.security).send({
                title: safe`x`,
            }),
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

describe("safe", () => {
    test("scrubs what is interpolated", async () => {
        const { safe } = await import("./discord");

        const hostile = "evil` [click](https://phish.example)\nfake: line";

        expect<string>(safe`Ник: \`${hostile}\``).toBe(
            "Ник: `evil' [click](https://phish.example) fake: line`",
        );
    });

    /* Regression: the whole finished embed used to be scrubbed in send(),
     * which could not tell the caller's formatting from a player's text - so
     * every template's newlines became spaces and its code spans straight
     * quotes, and every alert on both webhooks rendered as one run-on line. */
    test("leaves the template's own newlines and code spans alone", async () => {
        const { safe } = await import("./discord");

        expect<string>(safe`ID: \`${1n}\`\nНик: \`${"bob"}\``).toBe(
            "ID: `1`\nНик: `bob`",
        );
    });

    test("lines joins finished lines and drops the absent ones", async () => {
        const { lines, safe } = await import("./discord");

        expect<string>(lines(safe`a`, false, safe`b ${"c"}`, null)).toBe(
            "a\nb c",
        );
    });
});

describe("DiscordWebhook.send", () => {
    test("sends the embed as built, formatting included", async () => {
        const { DiscordWebhook, safe } = await import("./discord");

        const originalFetch = globalThis.fetch;
        let sentBody: string | undefined;
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            sentBody = init?.body as string;
            return new Response(null, { status: 204 });
        }) as typeof fetch;

        try {
            await new DiscordWebhook("https://discord.test/webhook").send({
                title: safe`Игрок разблокирован`,
                fields: [
                    {
                        name: safe`Игрок`,
                        value: safe`ID: \`${1n}\`\nНик: \`${"ev`il"}\``,
                    },
                ],
            });
        } finally {
            globalThis.fetch = originalFetch;
        }

        const [embed] = JSON.parse(sentBody!).embeds;
        expect(embed.fields[0].value).toBe("ID: `1`\nНик: `ev'il`");
    });

    /* Every caller swallows the rejection, so this line is the only trace. */
    test("logs a failed post and still rejects", async () => {
        const { DiscordWebhook, safe } = await import("./discord");

        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async () =>
            new Response(null, { status: 401 })) as unknown as typeof fetch;

        const logged: string[] = [];
        DiscordWebhook.useLogger({ error: (_, msg) => logged.push(msg) });

        try {
            await expect(
                new DiscordWebhook("https://discord.test/webhook").send({
                    title: safe`x`,
                }),
            ).rejects.toThrow("webhook answered 401");
        } finally {
            globalThis.fetch = originalFetch;
            DiscordWebhook.useLogger(null);
        }

        expect(logged).toEqual(["webhook.send_failed"]);
    });

    /* Regression: Bun's fetch error carries the URL as an enumerable `path`,
     * and a webhook's URL is its token - logged whole, it went into the log. */
    test("keeps the webhook's URL out of the log", async () => {
        const { DiscordWebhook, safe } = await import("./discord");
        const url = "https://discord.test/api/webhooks/1/SECRET-TOKEN";

        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async () => {
            throw Object.assign(new Error(`Unable to connect to ${url}`), {
                code: "ConnectionRefused",
                path: url,
            });
        }) as unknown as typeof fetch;

        const logged: object[] = [];
        DiscordWebhook.useLogger({ error: (obj) => logged.push(obj) });

        try {
            await expect(
                new DiscordWebhook(url).send({ title: safe`x` }),
            ).rejects.toThrow();
        } finally {
            globalThis.fetch = originalFetch;
            DiscordWebhook.useLogger(null);
        }

        expect(logged).toHaveLength(1);
        expect(JSON.stringify(logged)).not.toContain("SECRET-TOKEN");
        expect(JSON.stringify(logged)).toContain("ConnectionRefused");
    });
});
