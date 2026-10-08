import { DiscordWebhook, lines, safe } from "./discord";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";
import { snowflake } from "../generator";
import * as translate from "../translate";
import type { MongoBan } from "@modules/bans";
import type { MongoTag } from "@modules/tags/entity";

/** `<t:...>` for when a player's account was created, from their id. */
const registered = (player: MongoUser) =>
    Math.ceil(snowflake.decode(player.id).timestamp / 1000);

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
            title: safe`Игрок заблокирован`,
            fields: [
                {
                    name: safe`Модератор`,
                    value: safe`ID: \`${moderator.id}\`\nНик: \`${moderator.username}\``,
                },
                {
                    name: safe`Игрок`,
                    value: safe`ID: \`${player.id}\`\nНик: \`${player.username}\`\nДата регистрации: <t:${registered(player)}>`,
                },
                {
                    name: safe`Информация`,
                    value: lines(
                        safe`Причина: \`${ban.reason ? ban.reason : "не указана"}\``,
                        ban.until
                            ? safe`Активна до: <t:${Math.floor(ban.until.getTime() / 1000)}>`
                            : safe`Активна до: взрыва вселенной`,
                    ),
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
            title: safe`Область холста закрашена`,
            fields: [
                {
                    name: safe`Модератор`,
                    value: safe`ID: \`${moderator.id}\`\nНик: \`${moderator.username}\``,
                },
                {
                    name: safe`Область`,
                    value: safe`(${startX}, ${startY}) — (${endX}, ${endY})`,
                },
                {
                    name: safe`Цвет`,
                    value: safe`${translate.string(color)}`,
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
        existingBan = null,
        archived,
    }: {
        moderator: MongoUser;
        player: MongoUser;
        hours: number;
        pixels: number;
        ban: MongoBan | null;
        /** Already live when `ban` was asked for, so none was issued. */
        existingBan?: MongoBan | null;
        archived: boolean;
    }) {
        return this.send({
            title: safe`Пиксели игрока откачены`,
            fields: [
                {
                    name: safe`Модератор`,
                    value: safe`ID: \`${moderator.id}\`\nНик: \`${moderator.username}\``,
                },
                {
                    name: safe`Игрок`,
                    value: safe`ID: \`${player.id}\`\nНик: \`${player.username}\``,
                },
                {
                    name: safe`Откат`,
                    value: lines(
                        safe`Период: \`${hours} ч\``,
                        safe`Пикселей: \`${pixels}\``,
                        ban
                            ? safe`Блокировка: \`${ban.id}\``
                            : existingBan
                              ? safe`Блокировка: уже была, \`${existingBan.id}\``
                              : safe`Блокировка: нет`,
                    ),
                },
                /* Only when the archive rewrite was actually skipped - the
                 * common case (archived: true) says nothing new, but a
                 * moderator needs to see this the moment it happens, not
                 * dig it out of a server log after the fact. */
                ...(archived
                    ? []
                    : [
                          {
                              name: safe`⚠️ Архив не переписан`,
                              value: safe`Канвас восстановлен, но запись сезона всё ещё содержит откаченные пиксели - статистика и тепловая карта будут учитывать их до следующего успешного отката.`,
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
                ? safe`Тег изменён модератором`
                : safe`Тег переименован`,
            fields: [
                {
                    name: viaModerator ? safe`Модератор` : safe`Владелец`,
                    value: safe`ID: \`${actor.id}\`\nНик: \`${actor.username}\``,
                },
                {
                    name: safe`Тег`,
                    value: lines(
                        safe`ID: \`${tag.id}\``,
                        safe`Было: \`${tag.name}\``,
                        viaModerator &&
                            safe`Владелец: \`${owner.username}\` (\`${owner.id}\`)`,
                    ),
                },
                {
                    name: safe`Изменения`,
                    value: lines(
                        ...Object.entries(changes).map(
                            ([key, value]) => safe`${key}: \`${value}\``,
                        ),
                    ),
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
            title: safe`Тег расформирован модератором`,
            fields: [
                {
                    name: safe`Модератор`,
                    value: safe`ID: \`${moderator.id}\`\nНик: \`${moderator.username}\``,
                },
                {
                    name: safe`Тег`,
                    value: safe`ID: \`${tag.id}\`\nНазвание: \`${tag.name}\`\nВладелец: \`${owner.username}\` (\`${owner.id}\`)`,
                },
            ],
            color: 0xf35151,
        });
    }

    unban({ moderator, player }: { moderator: MongoUser; player: MongoUser }) {
        return this.send({
            title: safe`Игрок разблокирован`,
            fields: [
                {
                    name: safe`Модератор`,
                    value: safe`ID: \`${moderator.id}\`\nНик: \`${moderator.username}\``,
                },
                {
                    name: safe`Игрок`,
                    value: safe`ID: \`${player.id}\`\nНик: \`${player.username}\`\nДата регистрации: <t:${registered(player)}>`,
                },
            ],
            color: 0x7ad53e,
        });
    }
}

export const moderation = new ModerationWebhook();
