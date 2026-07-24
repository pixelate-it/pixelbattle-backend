import { DiscordWebhook } from "./discord";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";
import { snowflake } from "../generator";

// Warning-amber palette, deliberately distinct from the moderation webhook's
// red/green/yellow so automated anti-bot telemetry reads differently at a
// glance from human-actioned moderation events.
const COLOR_LOCKOUT = 0xe67e22;
const COLOR_TIMING = 0xf1c40f;

function humanizeDuration(ms: number): string {
    if (ms < 60_000) return `${Math.round(ms / 1000)}с`;
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)} мин`;
    return `${(ms / 3_600_000).toFixed(1)} ч`;
}

class SecurityWebhook extends DiscordWebhook {
    constructor() {
        super(config.webhook.security);
    }

    lockout({
        ip,
        tier,
        durationMs,
    }: {
        ip: string;
        tier: number;
        durationMs: number;
    }) {
        return this.send({
            title: "IP заблокирован (антибот)",
            fields: [
                {
                    name: "Адрес",
                    value: `\`${ip}\``,
                },
                {
                    name: "Уровень",
                    value:
                        tier === 1
                            ? "1 (первая блокировка)"
                            : `${tier} (эскалация)`,
                    inline: true,
                },
                {
                    name: "Длительность",
                    value: humanizeDuration(durationMs),
                    inline: true,
                },
            ],
            color: COLOR_LOCKOUT,
            timestamp: new Date().toISOString(),
        });
    }

    suspiciousTiming({
        player,
        streak,
        driftMs,
    }: {
        player: MongoUser;
        streak: number;
        driftMs: number;
    }) {
        return this.send({
            title: "Подозрительный тайминг размещения",
            fields: [
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player._id}\`\n` +
                        `Ник: \`${player.username}\`\n` +
                        `Дата регистрации: <t:${Math.ceil(snowflake.decode(player._id).timestamp / 1000)}>`,
                },
                {
                    name: "Серия",
                    value: `${streak} подряд`,
                    inline: true,
                },
                {
                    name: "Отклонение",
                    value: `±${driftMs} мс от кулдауна`,
                    inline: true,
                },
            ],
            color: COLOR_TIMING,
            timestamp: new Date().toISOString(),
        });
    }
}

export const security = new SecurityWebhook();
