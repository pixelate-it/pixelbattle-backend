import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag, SNOWFLAKE_PARAM } from "../types";
import { removeMember } from "../service";

export const leaveTag: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "POST",
    url: "/:id/leave",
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

        // Throws TagOwnerCannotLeaveError for the owner: walking away would
        // leave a tag nobody can administer.
        await removeMember(request.server, tag, request.user!._id);

        return response.code(204).send();
    },
};
