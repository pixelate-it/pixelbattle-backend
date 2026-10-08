import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { TagDisbandedError } from "../../errors";
import { serializeTag } from "../serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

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
                id: SNOWFLAKE_PARAM,
            },
        },
    },
    config: { rateLimit: limit("read") },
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
