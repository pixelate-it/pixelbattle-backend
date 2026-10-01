import { DiscordWebhook, safe } from "./discord";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";
import { snowflake } from "../generator";

// Warning-amber palette, deliberately distinct from the moderation webhook's
// red/green/yellow so automated anti-bot telemetry reads differently at a
// glance from human-actioned moderation events.
const COLOR_LOCKOUT = 0xe67e22;
const COLOR_TIMING = 0xf1c40f;

// Keyed by `ViolationReason` (see the websocket plugin). A reason with no
// entry still renders - the raw slug is printed either way - so adding one
// there without touching this only costs the Russian gloss.
const VIOLATION_LABELS: Record<string, string> = {
    origin_missing: "запрос без Origin (не браузер)",
    pow_nonce: "неверное решение proof-of-work",
    pow_malformed: "нечитаемый ответ на proof-of-work",
    non_binary: "текстовый кадр вместо бинарного",
    packet_size: "недопустимый размер пакета",
    rate_limit: "превышен лимит сообщений в секунду",
    missing_timestamp: "конверт без timestamp",
    payload_shape: "конверт не от клиента",
    unknown_operation: "неизвестная операция",
    decode_failed: "не удалось разобрать конверт",
};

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
        address,
        reason,
        tier,
        durationMs,
    }: {
        ip: string;
        address: string;
        reason: string;
        tier: number;
        durationMs: number;
    }) {
        return this.send({
            title: safe`IP заблокирован (антибот)`,
            fields: [
                {
                    name: safe`Адрес`,
                    value: safe`\`${address}\``,
                },
                // `ip` is what actually armed the lockout and what the PoW
                // price is keyed by - an IPv6 /64, not one address, once
                // this differs from it. Shown only then: for an IPv4 caller
                // (or an IPv6 one at the narrowest /128) it would just repeat
                // the field above.
                ...(address !== ip
                    ? [
                          {
                              name: safe`Диапазон (ключ блокировки)`,
                              value: safe`\`${ip}\``,
                          },
                      ]
                    : []),
                {
                    // The strike that tipped it over. Without this the alert
                    // says an address was blocked and nothing about what it
                    // did, which is the first question every time.
                    name: safe`Причина`,
                    value: safe`\`${reason}\` — ${VIOLATION_LABELS[reason] ?? "неизвестное нарушение"}`,
                },
                {
                    name: safe`Уровень`,
                    value:
                        tier === 1
                            ? safe`1 (первая блокировка)`
                            : safe`${tier} (эскалация)`,
                    inline: true,
                },
                {
                    name: safe`Длительность`,
                    value: safe`${humanizeDuration(durationMs)}`,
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
            title: safe`Подозрительный тайминг размещения`,
            fields: [
                {
                    name: safe`Игрок`,
                    value: safe`ID: \`${player.id}\`\nНик: \`${player.username}\`\nДата регистрации: <t:${Math.ceil(snowflake.decode(player.id).timestamp / 1000)}>`,
                },
                {
                    name: safe`Серия`,
                    value: safe`${streak} подряд`,
                    inline: true,
                },
                {
                    name: safe`Отклонение`,
                    value: safe`±${driftMs} мс от кулдауна`,
                    inline: true,
                },
            ],
            color: COLOR_TIMING,
            timestamp: new Date().toISOString(),
        });
    }
}

export const security = new SecurityWebhook();
