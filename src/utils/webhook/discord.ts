export interface DiscordEmbed {
    title?: string;
    description?: string;
    color?: number;
    fields?: { name: string; value: string; inline?: boolean }[];
    timestamp?: string;
}

/* Every field below carries player/moderator-chosen text (a username at
 * minimum, sourced from an OAuth login that is never pattern-validated - see
 * fitUsername's own note) interpolated straight into a template literal by
 * its caller. A backtick in that text closes the inline-code span the
 * caller wrapped it in early, and whatever follows renders as live Markdown
 * - a link, bold text, a fake extra line - inside a channel moderators read
 * to make decisions. Escaping every caller's interpolation site individually
 * is one omission away from the same bug; this is the one place every embed
 * actually goes through. */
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

function sanitizeEmbed(embed: DiscordEmbed): DiscordEmbed {
    return {
        ...embed,
        title: embed.title !== undefined ? sanitize(embed.title) : undefined,
        description:
            embed.description !== undefined
                ? sanitize(embed.description)
                : undefined,
        fields: embed.fields?.map((field) => ({
            ...field,
            name: sanitize(field.name),
            value: sanitize(field.value),
        })),
    };
}

export class DiscordWebhook {
    constructor(private readonly url: string) {}

    async send(embed: DiscordEmbed) {
        // An unset URL (optional webhooks like `security`) is a no-op rather
        // than a crash - callers still get a resolved promise to `.catch` on.
        if (!this.url) return;

        return fetch(this.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ embeds: [sanitizeEmbed(embed)] }),
        });
    }

    async ping() {
        const response = await fetch(this.url);

        return response.ok;
    }
}
