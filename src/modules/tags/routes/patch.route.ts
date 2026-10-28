import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { config } from "@core/config";
import { isDuplicateKeyError } from "@core/database";
import { EntityNotFoundError } from "@core/errors/api";
import { TagNameTakenError, TagRenameCooldownError } from "../errors";
import type { TagJoinMode } from "../entity";
import {
    COLOR_SCHEMA,
    JOIN_MODE_SCHEMA,
    NAME_SCHEMA,
    requireOwnedOrModeratedTag,
} from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { serializeTag } from "./serialize";
import { renameCooldown } from "../cooldown";
import { webhook } from "@utils";
import { limit } from "@core/rate-limit";

interface Body {
    name?: string;
    joinMode?: TagJoinMode;
    color?: string | null;
}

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
    config: { rateLimit: limit("write") },
    async handler(request, response) {
        const { tag, viaModerator } = await requireOwnedOrModeratedTag(
            request,
            request.params.id,
        );

        const renaming = request.body.name !== undefined;

        /* What the rename cooldown held before this request armed it, so a
         * failed write can put it back rather than leave a cooldown for a rename
         * that never happened. `undefined` means there was nothing. */
        let previousUntil: number | undefined;

        /* findByName excludes a dissolved tag, so renaming onto one's old name
         * is allowed - the same freeing that applies to founding a new tag
         * with it. Its own document is not in its way: a rename that only
         * changes the case of the name it already has is still a rename. */
        if (renaming) {
            const holder = await request.server.repository.tags.findByName(
                request.body.name!,
            );

            if (holder && holder.id !== tag.id) throw new TagNameTakenError();

            // Moderators bypass this - the whole point of the override is to
            // fix a name over the owner's head without waiting on a cooldown
            // the owner's own last rename armed.
            if (!viaModerator && renameCooldown.has(tag.id)) {
                throw new TagRenameCooldownError(renameCooldown.get(tag.id)!);
            }

            /* Armed here, in the same synchronous turn as the check above, and
             * not after the write.
             *
             * Checked-then-armed across an awaited `updateOne`, two renames
             * submitted together - a double-click, a client retry - both read the
             * cooldown as clear and both went through, so a tag changed name
             * twice inside a window whose whole purpose is to stop a prominent
             * one being cycled back and forth. Nothing between this line and the
             * check can yield, so the second request loses.
             *
             * Armed regardless of who renamed it: a moderator's corrective
             * rename has to stick for the same cooldown, or the owner can just
             * rename straight back the moment it lands. */
            previousUntil = renameCooldown.get(tag.id);
            renameCooldown.set(tag.id, config.tags.renameCooldownMs);
        }

        try {
            /* Live as part of the write, as `disband` is: the read above can
             * be a disband ago, and the write then renamed a dead tag, armed
             * its cooldown and posted the change to the moderation channel. */
            const updated = await request.server.repository.tags.updateOne(
                { id: tag.id, disbandedAt: null },
                request.body,
            );
            if (!updated) throw new EntityNotFoundError("tag");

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

            return response.code(200).send(serializeTag(updated));
        } catch (err) {
            /* The rename did not happen, so the cooldown it armed has to go
             * back the way it was - otherwise a name collision costs the owner
             * two hours for a rename the database refused. */
            if (renaming) {
                if (previousUntil === undefined) renameCooldown.delete(tag.id);
                else renameCooldown.set(tag.id, previousUntil - Date.now());
            }

            // Renaming onto a name someone else holds - see post.route.ts.
            if (isDuplicateKeyError(err, "tags_name_live_uidx")) {
                throw new TagNameTakenError();
            }

            throw err;
        }
    },
};
