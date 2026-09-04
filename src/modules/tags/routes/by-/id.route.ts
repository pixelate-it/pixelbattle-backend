import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { TagDisbandedError } from "../../errors";
import { serializeTag } from "../serialize";

export const getById: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "id/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const id = BigInt(request.params.id);
        const tag = await request.server.repository.tags.findById(id);

        /* Not collapsed into one 404, same as get-one.route.ts: an id is a
         * permanent identifier, so a disbanded tag's id most often means a
         * link that used to work, not one that was never valid - the reader
         * gets told which case it is. */
        if (!tag) throw new EntityNotFoundError("tag");
        if (tag.disbandedAt !== null) throw new TagDisbandedError(tag.name);

        return response.code(200).send(serializeTag(tag));
    },
};
