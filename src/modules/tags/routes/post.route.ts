import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    AlreadyInTagError,
    TagAlreadyOwnedError,
    TagNameTakenError,
} from "@core/errors/api";
import { TagJoinMode } from "../entity";
import { DUPLICATE_KEY } from "../repository";
import { COLOUR_SCHEMA, JOIN_MODE_SCHEMA, NAME_SCHEMA } from "../types";
import { serializeTag } from "./serialize";

interface Body {
    name: string;
    joinMode?: TagJoinMode;
    colour?: string | null;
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
                colour: COLOUR_SCHEMA,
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
            colour = null,
        } = request.body;

        // One tag per founder, so squatting names costs an account each.
        const owned = await request.server.repository.tags.findOwnedBy(
            user._id,
        );
        if (owned) throw new TagAlreadyOwnedError();

        // Founding is joining; an explicit leave first keeps that unsurprising.
        if (user.tag !== null) throw new AlreadyInTagError();

        let tag;
        try {
            tag = await request.server.repository.tags.create({
                name,
                creator: user._id,
                joinMode,
                colour,
            });
        } catch (err) {
            /* Caught rather than pre-checked: a findByName beforehand races
             * two founders picking the same name. The unique index is the only
             * thing that can actually decide it - same approach as
             * users/routes/patch.route.ts takes for usernames. */
            if ((err as { code?: number }).code === DUPLICATE_KEY) {
                throw new TagNameTakenError();
            }

            throw err;
        }

        /* memberCount was created as 1 for the founder, so this write only has
         * to move the user. Unconditional `tag` filter is safe: nothing else
         * can have joined a tag that did not exist a moment ago. */
        await request.server.repository.users.updateOne({ _id: user._id }, {
            $set: { tag: tag._id },
        } as object);

        request.server.log.info(
            { tag: tag._id.toString(), name, owner: user._id.toString() },
            "tag.created",
        );

        return response.code(201).send(serializeTag(tag));
    },
};
