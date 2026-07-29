import { DiscordWebhook } from "./discord";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";
import { snowflake } from "../generator";
import * as translate from "../translate";
import type { MongoBan } from "@modules/bans";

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
                        `ID: \`${moderator._id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player._id}\`\n` +
                        `Ник: \`${player.username}\`\n` +
                        `Дата регистрации: <t:${Math.ceil(snowflake.decode(player._id).timestamp / 1000)}>`,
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
                        `ID: \`${moderator._id}\`\n` +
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
    }: {
        moderator: MongoUser;
        player: MongoUser;
        hours: number;
        pixels: number;
        ban: MongoBan | null;
    }) {
        return this.send({
            title: "Пиксели игрока откачены",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator._id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player._id}\`\n` +
                        `Ник: \`${player.username}\``,
                },
                {
                    name: "Откат",
                    value:
                        `Период: \`${hours} ч\`\n` +
                        `Пикселей: \`${pixels}\`\n` +
                        `Блокировка: ${ban ? `\`${ban._id}\`` : "нет"}`,
                },
            ],
            color: 0xf39051,
        });
    }

    unban({ moderator, player }: { moderator: MongoUser; player: MongoUser }) {
        return this.send({
            title: "Игрок разблокирован",
            fields: [
                {
                    name: "Модератор",
                    value:
                        `ID: \`${moderator._id}\`\n` +
                        `Ник: \`${moderator.username}\``,
                },
                {
                    name: "Игрок",
                    value:
                        `ID: \`${player._id}\`\n` +
                        `Ник: \`${player.username}\`\n` +
                        `Дата регистрации: <t:${Math.ceil(snowflake.decode(player._id).timestamp / 1000)}>`,
                },
            ],
            color: 0x7ad53e,
        });
    }
}

export const moderation = new ModerationWebhook();
