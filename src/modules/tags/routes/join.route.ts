import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag, SNOWFLAKE_PARAM } from "../types";
import { join } from "../service";

export const joinTag: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "POST",
    url: "/:id/join",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "30s",
        },
    },
    async handler(request, response) {
        const tag = await requireTag(request, request.params.id);

        const joined = await join(request.server, tag, request.user!._id);

        /* 200 when they are in, 202 when the owner still has to accept - the
         * client needs to tell "you're a member now" from "we'll let you
         * know" without inspecting the body. */
        return response.code(joined ? 200 : 202).send({ joined });
    },
};
