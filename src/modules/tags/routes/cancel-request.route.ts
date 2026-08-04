import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag, SNOWFLAKE_PARAM } from "../types";
import { cancelRequest } from "../service";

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
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "30s",
        },
    },
    async handler(request, response) {
        const tag = await requireTag(request, request.params.id);

        await cancelRequest(request.server, tag, request.user!._id);

        return response.code(204).send();
    },
};
