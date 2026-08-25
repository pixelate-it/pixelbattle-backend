import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    AlreadyInTagError,
    TagAlreadyOwnedError,
    TagDisbandCooldownError,
    TagNameTakenError,
} from "../errors";
import { config } from "@core/config";
import { UserRole } from "@modules/users";
import { TagJoinMode } from "../entity";
import { COLOR_SCHEMA, JOIN_MODE_SCHEMA, NAME_SCHEMA } from "../types";
import { serializeTag } from "./serialize";

interface Body {
    name: string;
    joinMode?: TagJoinMode;
    color?: string | null;
}

/** Postgres's duplicate-key error, raised by the unique index on `name`. */
const DUPLICATE_KEY = "23505";

export const post: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: Body }
> = {
    method: "POST",
    url: "/",
    schema: {
        body: {
            type: "object",
            required: ["name"],
            additionalProperties: false,
            properties: {
                name: NAME_SCHEMA,
                joinMode: JOIN_MODE_SCHEMA,
                color: COLOR_SCHEMA,
            },
        },
    },
    config: {
        /* Name-squatting is already bounded by one tag per account; this only
         * has to make scripting many accounts slow. Kept deliberately loose
         * because the limiter keys on IP, and a large share of players sit
         * behind carrier-grade NAT - at 1/60s a single founder would lock out
         * everyone else on their network, and most of those rejections would
         * be legitimate people rather than the abuse being targeted. */
        rateLimit: {
            max: 5,
            timeWindow: "60s",
        },
    },
    async handler(request, response) {
        const user = request.user!;
        const {
            name,
            joinMode = TagJoinMode.Public,
            color = null,
        } = request.body;

        // One tag per founder, so squatting names costs an account each.
        const owned = await request.server.repository.tags.findOwnedBy(user.id);
        if (owned) throw new TagAlreadyOwnedError();

        // Founding is joining; an explicit leave first keeps that unsurprising.
        if (user.tag !== null) throw new AlreadyInTagError();

        /* Before the cooldown, deliberately. Both refusals can be true at once,
         * and the cooldown's answer - "try again in a week" - sends someone
         * away to retry a name that will still be taken when they get back.
         * The name is the thing they can act on now.
         *
         * A dissolved tag counts as holding its name: it keeps it on the
         * leaderboard for as long as its pixels are on the canvas, and a second
         * tag wearing it is the duplicate this was reported as. Still only a
         * message - the unique index is what decides the case two founders take
         * the same free name in one tick. */
        if (await request.server.repository.tags.findNameHolder(name)) {
            throw new TagNameTakenError();
        }

        /* Dissolving a tag frees its name at once, so without a cost attached
         * one account can churn through names as fast as it can type. Staff are
         * exempt: they clean these up, and the cooldown exists to slow abuse
         * rather than to police the people handling it. */
        if (user.role < UserRole.Moderator) {
            const disbanded =
                await request.server.repository.tags.lastDisbandedBy(user.id);

            if (disbanded) {
                const until =
                    disbanded.getTime() + config.tags.disbandCooldownMs;

                if (Date.now() < until)
                    throw new TagDisbandCooldownError(until);
            }
        }

        let tag;
        try {
            tag = await request.server.repository.tags.create({
                name,
                creator: user.id,
                joinMode,
                color,
            });
        } catch (err) {
            /* Caught rather than pre-checked: a findByName beforehand races
             * two founders picking the same name. The unique index is the only
             * thing that can actually decide it - same approach as
             * users/routes/patch.route.ts takes for usernames. */
            if ((err as { code?: string }).code === DUPLICATE_KEY) {
                throw new TagNameTakenError();
            }

            throw err;
        }

        /* memberCount was created as 1 for the founder, so this write only has
         * to move the user. Unconditional `tag` filter is safe: nothing else
         * can have joined a tag that did not exist a moment ago. */
        await request.server.repository.users.updateOne(
            { id: user.id },
            { tag: tag.id },
        );

        request.server.log.info(
            { tag: tag.id.toString(), name, owner: user.id.toString() },
            "tag.created",
        );

        return response.code(201).send(serializeTag(tag));
    },
};
