import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { TagNameTakenError } from "@core/errors/api";
import type { TagJoinMode } from "../entity";
import { DUPLICATE_KEY } from "../repository";
import {
    COLOUR_SCHEMA,
    JOIN_MODE_SCHEMA,
    NAME_SCHEMA,
    requireOwnedTag,
    SNOWFLAKE_PARAM,
} from "../types";
import { serializeTag } from "./serialize";

interface Body {
    name?: string;
    joinMode?: TagJoinMode;
    colour?: string | null;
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
                colour: COLOUR_SCHEMA,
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

        try {
            const updated = await request.server.repository.tags.updateOne(
                { _id: tag._id },
                { $set: request.body } as object,
            );

            return response.code(200).send(serializeTag(updated ?? tag));
        } catch (err) {
            // Renaming onto a name someone else holds - see post.route.ts.
            if ((err as { code?: number }).code === DUPLICATE_KEY) {
                throw new TagNameTakenError();
            }

            throw err;
        }
    },
};
