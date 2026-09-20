import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    AlreadyInTagError,
    TagAlreadyOwnedError,
    TagDisbandCooldownError,
    TagNameTakenError,
} from "../errors";
import { config } from "@core/config";
import { isDuplicateKeyError } from "@core/database";
import { UserRole } from "@modules/users";
import { TagJoinMode } from "../entity";
import { COLOR_SCHEMA, JOIN_MODE_SCHEMA, NAME_SCHEMA } from "../types";
import { serializeTag } from "./serialize";

interface Body {
    name: string;
    joinMode?: TagJoinMode;
    color?: string | null;
}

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

        /* These three checks read different rows and don't depend on each
         * other's results, only their outcomes gate which error is thrown -
         * so they run concurrently and are then applied in the same priority
         * order the sequential version used, rather than each waiting on the
         * one before it. lastDisbandedBy is fetched unconditionally too: it's
         * a cheap query and skipping it for Moderator+ would only complicate
         * the Promise.all for a saving that doesn't matter on an admin path. */
        const [owned, holder, disbanded] = await Promise.all([
            request.server.repository.tags.findOwnedBy(user.id),
            request.server.repository.tags.findByName(name),
            request.server.repository.tags.lastDisbandedBy(user.id),
        ]);

        // One tag per founder, so squatting names costs an account each.
        if (owned) throw new TagAlreadyOwnedError();

        // Founding is joining; an explicit leave first keeps that unsurprising.
        if (user.tag !== null) throw new AlreadyInTagError();

        /* Before the cooldown, deliberately. Both refusals can be true at once,
         * and the cooldown's answer - "try again in a week" - sends someone
         * away to retry a name that will still be taken when they get back.
         * The name is the thing they can act on now.
         *
         * findByName excludes a dissolved tag, so its name is free the moment
         * it is - the leaderboard is expected to carry the name twice for as
         * long as the old row's pixels are on the canvas, and marks that row
         * rather than linking to it. Still only a message - the unique index
         * is what decides the case two founders take the same free name in
         * one tick. */
        if (holder) throw new TagNameTakenError();

        /* Dissolving a tag frees its name at once, so without a cost attached
         * one account can churn through names as fast as it can type. Staff are
         * exempt: they clean these up, and the cooldown exists to slow abuse
         * rather than to police the people handling it. */
        if (user.role < UserRole.Moderator && disbanded) {
            const until = disbanded.getTime() + config.tags.disbandCooldownMs;

            if (Date.now() < until) throw new TagDisbandCooldownError(until);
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
            if (isDuplicateKeyError(err, "tags_name_live_uidx")) {
                throw new TagNameTakenError();
            }

            /* Same reasoning one line up, for the other invariant this route
             * states and cannot enforce on its own: `findOwnedBy` above races a
             * second `POST /tags` from the same founder (a double-click, a
             * client retry), both read "no tag", and both insert. The index
             * added in 007 is the only thing that can decide it - without it
             * the loser's row survives as a live tag its founder owns but is
             * not a member of. */
            if (isDuplicateKeyError(err, "tags_owner_live_uidx")) {
                throw new TagAlreadyOwnedError();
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
