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
import { assertTransferOpen } from "../service";
import { COLOR_SCHEMA, JOIN_MODE_SCHEMA, NAME_SCHEMA } from "../types";
import { serializeTag } from "./serialize";
import { limit } from "@core/rate-limit";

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
    config: { rateLimit: limit("sensitive") },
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

        /* Founding is joining a tag nobody has played for yet, so after the
         * window it is the same move as any other - and the cheapest way
         * round the window if it were not checked here. */
        await assertTransferOpen(request.server, user.id, null);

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

        let founded;
        try {
            /* The insert and the founder's move are one transaction. `user.tag`
             * above was read before any of this, and a join of the founder's
             * own landing in between (a public tag, or an owner accepting
             * their request) made them a member of two tags as far as the
             * other tag's count was concerned. The move is conditioned on no
             * tag at all and rolls the insert back when it misses - see
             * `TagRepository.found` for why that is not a delete afterwards. */
            founded = await request.server.repository.tags.found({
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

        if (!founded) throw new AlreadyInTagError();

        const { tag, founder } = founded;

        /* The founder's row changed outside UserRepository, so its cached
         * copy - the one `request.user` came from - is dropped here. */
        request.server.repository.users.invalidate([user, founder]);

        request.server.log.info(
            { tag: tag.id.toString(), name, owner: user.id.toString() },
            "tag.created",
        );

        return response.code(201).send(serializeTag(tag));
    },
};
