export interface DiscordEmbed {
    title?: string;
    description?: string;
    color?: number;
    fields?: { name: string; value: string; inline?: boolean }[];
    timestamp?: string;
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
            body: JSON.stringify({ embeds: [embed] }),
        });
    }

    async ping() {
        const response = await fetch(this.url);

        return response.ok;
    }
}
