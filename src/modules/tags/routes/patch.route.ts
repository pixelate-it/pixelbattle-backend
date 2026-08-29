import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { config } from "@core/config";
import { TagNameTakenError, TagRenameCooldownError } from "../errors";
import type { TagJoinMode } from "../entity";
import {
    COLOR_SCHEMA,
    JOIN_MODE_SCHEMA,
    NAME_SCHEMA,
    requireOwnedOrModeratedTag,
    SNOWFLAKE_PARAM,
} from "../types";
import { serializeTag } from "./serialize";
import { renameCooldown } from "../cooldown";
import { webhook } from "@utils";

interface Body {
    name?: string;
    joinMode?: TagJoinMode;
    color?: string | null;
}

/** Postgres's duplicate-key error, raised by the unique index on `name`. */
const DUPLICATE_KEY = "23505";

export const patch: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Body: Body }
> = {
    method: "PATCH",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
        body: {
            type: "object",
            additionalProperties: false,
            minProperties: 1,
            properties: {
                name: NAME_SCHEMA,
                joinMode: JOIN_MODE_SCHEMA,
                color: COLOR_SCHEMA,
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "10s",
        },
    },
    async handler(request, response) {
        const { tag, viaModerator } = await requireOwnedOrModeratedTag(
            request,
            request.params.id,
        );

        const renaming = request.body.name !== undefined;

        /* The unique index only covers live tags, so renaming onto the name of
         * a dissolved one slipped straight through it - which is how two tags
         * called #Sevlig ended up on one leaderboard. A dissolved tag keeps its
         * name for as long as its pixels do, so it is not free to take.
         *
         * Its own document is not in its way: a rename that only changes the
         * case of the name it already has is still a rename. */
        if (renaming) {
            const holder = await request.server.repository.tags.findNameHolder(
                request.body.name!,
            );

            if (holder && holder.id !== tag.id) throw new TagNameTakenError();

            // Moderators bypass this - the whole point of the override is to
            // fix a name over the owner's head without waiting on a cooldown
            // the owner's own last rename armed.
            if (!viaModerator && renameCooldown.has(tag.id)) {
                throw new TagRenameCooldownError(renameCooldown.get(tag.id)!);
            }
        }

        try {
            const updated = await request.server.repository.tags.updateOne(
                { id: tag.id },
                request.body,
            );

            // A moderator patching someone else's tag is an override worth a
            // record; the owner patching their own is routine and unlogged,
            // except a rename - see TagRenameCooldownError's own note on why
            // that specifically gets watched.
            if (viaModerator || renaming) {
                // Not a moderator means the actor already *is* the owner -
                // no need to look them up again.
                const owner = viaModerator
                    ? await request.server.repository.users.findById(tag.owner)
                    : request.user!;
                if (owner) {
                    webhook.moderation
                        .tagPatch({
                            actor: request.user!,
                            tag,
                            owner,
                            changes: request.body,
                            viaModerator,
                        })
                        .catch(() => {});
                }
            }

            // Armed regardless of who renamed it: a moderator's corrective
            // rename has to stick for the same cooldown, or the owner can
            // just rename straight back the moment it lands.
            if (renaming) renameCooldown.set(tag.id, config.tags.renameCooldownMs);

            return response.code(200).send(serializeTag(updated ?? tag));
        } catch (err) {
            // Renaming onto a name someone else holds - see post.route.ts.
            if ((err as { code?: string }).code === DUPLICATE_KEY) {
                throw new TagNameTakenError();
            }

            throw err;
        }
    },
};
