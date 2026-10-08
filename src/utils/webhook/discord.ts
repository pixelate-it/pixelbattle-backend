declare const markdownBrand: unique symbol;

/**
 * Embed text whose interpolated values have been through `sanitize`, and
 * whose own formatting has not.
 *
 * Only `safe` makes one, and every text field of `DiscordEmbed` takes one - so
 * an embed built from a bare template literal does not compile, which is
 * what keeps "every interpolation is scrubbed" true without a caller having
 * to remember it.
 */
export type Markdown = string & { readonly [markdownBrand]: true };

export interface DiscordEmbed {
    title?: Markdown;
    description?: Markdown;
    color?: number;
    fields?: { name: Markdown; value: Markdown; inline?: boolean }[];
    timestamp?: string;
}

/**
 * Builds embed text, scrubbing only what is interpolated into it.
 *
 * The template's own text is the caller's formatting - the `\n` between
 * lines, the backticks of a code span - and passes through as written. Every
 * `${value}` is untrusted until shown otherwise and goes through `sanitize`.
 *
 * This replaced scrubbing the finished embed in `send()`, which could not
 * tell the two apart: it turned every template's newlines into spaces and its
 * code spans into straight quotes, so every embed on both webhooks rendered
 * as one run-on line.
 *
 * Do not interpolate one `safe` result into another - it would be scrubbed a
 * second time, formatting and all. Join finished lines with `lines`.
 *
 * Not called `md`: Prettier formats a template tagged `md` or `markdown` as
 * embedded Markdown, and reflowed every one of these onto lines of its own.
 */
export function safe(
    strings: TemplateStringsArray,
    ...values: unknown[]
): Markdown {
    let out = strings[0] ?? "";

    values.forEach((value, index) => {
        out += sanitize(String(value)) + (strings[index + 1] ?? "");
    });

    return out as Markdown;
}

/** Joins finished lines, dropping `false`/`null`/`undefined` ones. */
export function lines(
    ...parts: (Markdown | false | null | undefined)[]
): Markdown {
    return parts.filter(Boolean).join("\n") as Markdown;
}

/* What an interpolated value is scrubbed of. Player/moderator-chosen text (a
 * username at minimum, sourced from an OAuth login that is never
 * pattern-validated - see fitUsername's own note) goes inside an inline-code
 * span; a backtick in it closes the span early, and whatever follows renders
 * as live Markdown - a link, bold text, a fake extra line - inside a channel
 * moderators read to make decisions. */
export function sanitize(value: string): string {
    let out = "";
    for (const ch of value) {
        const code = ch.codePointAt(0)!;
        // Backtick closes the code span the caller wrapped this in;
        // anything below 0x20 (control chars, including a raw newline)
        // or 0x7f (DEL) has no legitimate place in a one-line embed field.
        if (ch === "`") out += "'";
        else if (code < 0x20 || code === 0x7f) out += " ";
        else out += ch;
    }
    return out;
}

/** The slice of pino a failed send is reported through. */
export interface WebhookLogger {
    error(obj: object, msg: string): void;
}

export class DiscordWebhook {
    constructor(private readonly url: string) {}

    /* Module singletons, built before any app exists, so the logger is set at
     * boot rather than passed in. Unset (a test, a scratch script) means a
     * failure is only the rejection. */
    private static logger: WebhookLogger | null = null;

    static useLogger(logger: WebhookLogger | null) {
        DiscordWebhook.logger = logger;
    }

    /**
     * Posts one embed. A failure is logged here as `webhook.send_failed` and
     * still rejects - every caller fires and forgets with `.catch(() => {})`,
     * so this log line is the only trace a lost audit post leaves.
     */
    async send(embed: DiscordEmbed) {
        // An unset URL (optional webhooks like `security`) is a no-op rather
        // than a crash - callers still get a resolved promise to `.catch` on.
        if (!this.url) return;

        try {
            return await this.post(embed);
        } catch (err) {
            DiscordWebhook.logger?.error(
                {
                    err: this.redact(err),
                    webhook: this.constructor.name,
                    title: embed.title,
                },
                "webhook.send_failed",
            );
            throw err;
        }
    }

    /**
     * What of a failed post can be logged.
     *
     * Not the error whole: Bun puts a failed fetch's URL on it as an
     * enumerable `path`, which the logger's error serializer copies - and a
     * webhook's URL is its credential. Anyone reading the log could then post
     * to the moderation channel as this server.
     */
    private redact(err: unknown) {
        const { name, message, code } = (err ?? {}) as {
            name?: unknown;
            message?: unknown;
            code?: unknown;
        };

        return {
            type: typeof name === "string" ? name : "Error",
            message:
                typeof message === "string"
                    ? message.replaceAll(this.url, "<webhook url>")
                    : String(err),
            ...(typeof code === "string" ? { code } : {}),
        };
    }

    private async post(embed: DiscordEmbed) {
        /* Bounded, and judged by its status. Every caller fires this and
         * forgets it, so a hung Discord used to hold a socket open forever
         * and a 4xx/429 resolved like a success - the audit post was lost
         * with nothing in the log. A rejection here is logged by `send()`;
         * one retry honours a 429's own `retry_after`. */
        for (let attempt = 0; ; attempt++) {
            const response = await fetch(this.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ embeds: [embed] }),
                signal: AbortSignal.timeout(DiscordWebhook.timeoutMs),
            });

            if (response.ok) return response;

            if (response.status === 429 && attempt === 0) {
                const body = (await response.json().catch(() => null)) as {
                    retry_after?: number;
                } | null;
                const waitMs = Math.min(
                    Math.max((body?.retry_after ?? 1) * 1000, 0),
                    DiscordWebhook.timeoutMs,
                );
                await Bun.sleep(waitMs);
                continue;
            }

            throw new Error(`webhook answered ${response.status}`);
        }
    }

    private static readonly timeoutMs = 10_000;

    async ping() {
        const response = await fetch(this.url);

        return response.ok;
    }
}
