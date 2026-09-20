import { DiscordWebhook } from "./discord";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";
import { snowflake } from "../generator";
import * as translate from "../translate";
import type { MongoBan } from "@modules/bans";
import type { MongoTag } from "@modules/tags/entity";

class ModerationWebhook extends DiscordWebhook {
    constructor() {
        super(config.webhook.moderation);
    }

    ban({
        moderator,
        player,
        ban,
    }: {
        moderator: MongoUser;
        player: MongoUser;
        ban: MongoBan;
    }) {
        return this.send({
            title: "Игрок заблокирован",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator.id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player.id}\`\n` +
                        `Ник: \`${player.username}\`\n` +
                        `Дата регистрации: <t:${Math.ceil(snowflake.decode(player.id).timestamp / 1000)}>`,
                },
                {
                    name: "Информация",
                    value:
                        `Причина: \`${ban.reason ? ban.reason : "не указана"}\`\n` +
                        `Активна до: ${ban.until ? `<t:${Math.floor(ban.until.getTime() / 1000)}>` : "взрыва вселенной"}`,
                },
            ],
            color: 0xf35151,
        });
    }

    fill({
        moderator,
        startX,
        startY,
        endX,
        endY,
        color,
    }: {
        moderator: MongoUser;
        startX: number;
        startY: number;
        endX: number;
        endY: number;
        color: number;
    }) {
        return this.send({
            title: "Область холста закрашена",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator.id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Область",
                    value: `(${startX}, ${startY}) — (${endX}, ${endY})`,
                },
                {
                    name: "Цвет",
                    value: translate.string(color),
                },
            ],
            color: 0xf3d651,
        });
    }

    rollback({
        moderator,
        player,
        hours,
        pixels,
        ban,
        archived,
    }: {
        moderator: MongoUser;
        player: MongoUser;
        hours: number;
        pixels: number;
        ban: MongoBan | null;
        archived: boolean;
    }) {
        return this.send({
            title: "Пиксели игрока откачены",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator.id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player.id}\`\n` +
                        `Ник: \`${player.username}\``,
                },
                {
                    name: "Откат",
                    value:
                        `Период: \`${hours} ч\`\n` +
                        `Пикселей: \`${pixels}\`\n` +
                        `Блокировка: ${ban ? `\`${ban.id}\`` : "нет"}`,
                },
                /* Only when the archive rewrite was actually skipped - the
                 * common case (archived: true) says nothing new, but a
                 * moderator needs to see this the moment it happens, not
                 * dig it out of a server log after the fact. */
                ...(archived
                    ? []
                    : [
                          {
                              name: "⚠️ Архив не переписан",
                              value:
                                  "Канвас восстановлен, но запись сезона всё ещё " +
                                  "содержит откаченные пиксели - статистика и " +
                                  "тепловая карта будут учитывать их до " +
                                  "следующего успешного отката.",
                          },
                      ]),
            ],
            color: 0xf39051,
        });
    }

    /**
     * A tag's fields were changed, either by its owner (only ever worth a
     * record when the change is a rename - see `TagRenameCooldownError`'s
     * own note) or by a moderator overriding ownership (worth a record for
     * any field, `requireOwnedOrModeratedTag`).
     */
    tagPatch({
        actor,
        tag,
        owner,
        changes,
        viaModerator,
    }: {
        actor: MongoUser;
        tag: MongoTag;
        owner: MongoUser;
        changes: { name?: string; joinMode?: number; color?: string | null };
        viaModerator: boolean;
    }) {
        return this.send({
            title: viaModerator
                ? "Тег изменён модератором"
                : "Тег переименован",
            fields: [
                {
                    name: viaModerator ? "Модератор" : "Владелец",
                    value: `ID: \`${actor.id}\`\nНик: \`${actor.username}\``,
                },
                {
                    name: "Тег",
                    value: [
                        `ID: \`${tag.id}\``,
                        `Было: \`${tag.name}\``,
                        viaModerator &&
                            `Владелец: \`${owner.username}\` (\`${owner.id}\`)`,
                    ]
                        .filter(Boolean)
                        .join("\n"),
                },
                {
                    name: "Изменения",
                    value: Object.entries(changes)
                        .map(([key, value]) => `${key}: \`${value}\``)
                        .join("\n"),
                },
            ],
            color: viaModerator ? 0xf3d651 : 0x51a5f3,
        });
    }

    tagDisband({
        moderator,
        tag,
        owner,
    }: {
        moderator: MongoUser;
        tag: MongoTag;
        owner: MongoUser;
    }) {
        return this.send({
            title: "Тег расформирован модератором",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator.id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Тег",
                    value:
                        `ID: \`${tag.id}\`\n` +
                        `Название: \`${tag.name}\`\n` +
                        `Владелец: \`${owner.username}\` (\`${owner.id}\`)`,
                },
            ],
            color: 0xf35151,
        });
    }

    unban({ moderator, player }: { moderator: MongoUser; player: MongoUser }) {
        return this.send({
            title: "Игрок разблокирован",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator.id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player.id}\`\n` +
                        `Ник: \`${player.username}\`\n` +
                        `Дата регистрации: <t:${Math.ceil(snowflake.decode(player.id).timestamp / 1000)}>`,
                },
            ],
            color: 0x7ad53e,
        });
    }
}

export const moderation = new ModerationWebhook();
