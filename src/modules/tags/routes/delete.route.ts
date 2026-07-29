import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireOwnedTag, SNOWFLAKE_PARAM } from "../types";
import { disband } from "../service";

export const remove: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "DELETE",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "60s",
        },
    },
    async handler(request, response) {
        const tag = await requireOwnedTag(request, request.params.id);

        await disband(request.server, tag);

        return response.code(204).send();
    },
};
