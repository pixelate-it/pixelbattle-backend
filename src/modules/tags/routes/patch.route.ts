import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { TagNameTakenError } from "../errors";
import type { TagJoinMode } from "../entity";
import {
    COLOR_SCHEMA,
    JOIN_MODE_SCHEMA,
    NAME_SCHEMA,
    requireOwnedTag,
    SNOWFLAKE_PARAM,
} from "../types";
import { serializeTag } from "./serialize";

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
        const tag = await requireOwnedTag(request, request.params.id);

        /* The unique index only covers live tags, so renaming onto the name of
         * a dissolved one slipped straight through it - which is how two tags
         * called #Sevlig ended up on one leaderboard. A dissolved tag keeps its
         * name for as long as its pixels do, so it is not free to take.
         *
         * Its own document is not in its way: a rename that only changes the
         * case of the name it already has is still a rename. */
        if (request.body.name !== undefined) {
            const holder = await request.server.repository.tags.findNameHolder(
                request.body.name,
            );

            if (holder && holder.id !== tag.id) throw new TagNameTakenError();
        }

        try {
            const updated = await request.server.repository.tags.updateOne(
                { id: tag.id },
                request.body,
            );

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
