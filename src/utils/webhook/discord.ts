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
        return fetch(this.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ embeds: [embed] })
        });
    }

    async ping() {
        const response = await fetch(this.url);

        return response.ok;
    }
}
