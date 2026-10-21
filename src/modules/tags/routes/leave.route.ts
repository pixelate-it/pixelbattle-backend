import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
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
        /* Disbanded tags too, unlike every other tag route. A disband is
         * three statements, and one failing past the first leaves members
         * pointing at a dead tag - unable to join or found another, since
         * both refuse a user who is in one. Leaving it is their way out. */
        const tag = await request.server.repository.tags.findById(
            BigInt(request.params.id),
        );
        if (!tag) throw new EntityNotFoundError("tag");

        // Throws TagOwnerCannotLeaveError for the owner: walking away would
        // leave a tag nobody can administer.
        await removeMember(request.server, tag, request.user!.id);

        return response.code(204).send();
    },
};
