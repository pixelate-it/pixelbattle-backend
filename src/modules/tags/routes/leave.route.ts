import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag } from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { removeMember } from "../service";
import { limit } from "@core/rate-limit";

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
    config: { rateLimit: limit("write") },
    async handler(request, response) {
        const tag = await requireTag(request, request.params.id);

        // Throws TagOwnerCannotLeaveError for the owner: walking away would
        // leave a tag nobody can administer.
        await removeMember(request.server, tag, request.user!.id);

        return response.code(204).send();
    },
};
