import { DiscordWebhook } from "./discord";
import { config } from "@core/config";

class ModerationWebhook extends DiscordWebhook {
    constructor() {
        super(config.webhook.moderation);
    }

    ban() {
        return this.send({ description: "ban" });
    }

    unban() {
        return this.send({ description: "unban" });
    }
}

export const moderation = new ModerationWebhook();
