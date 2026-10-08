import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag } from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { cancelRequest } from "../service";
import { limit } from "@core/rate-limit";

/**
 * Withdraws the caller's own application to a request-mode tag.
 *
 * `DELETE` on the same path `POST /:id/join` files it, because it is that
 * request being undone rather than a new action on the tag - and because
 * nothing else about the tag changes.
 *
 * Deliberately not restricted to the owner: this is the applicant's own row,
 * and the owner has accept/reject for the same queue.
 */
export const cancelTagRequest: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "DELETE",
    url: "/:id/join",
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

        await cancelRequest(request.server, tag, request.user!.id);

        return response.code(204).send();
    },
};
