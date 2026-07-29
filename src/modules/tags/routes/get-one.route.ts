import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireTag, SNOWFLAKE_PARAM } from "../types";
import { reconcileMembers } from "../service";
import { serializeTag } from "./serialize";

export const getOne: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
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
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const tag = await requireTag(request, request.params.id);

        /* This route already has the tag in hand, so measuring the members
         * costs one extra count and repairs the cached figure everywhere else
         * reads it. That is the whole reason `memberCount` is allowed to be
         * advisory. */
        const reconciled = await reconcileMembers(request.server, tag);

        const [pendingRequests, ownerUser] = await Promise.all([
            // Only the owner has any use for the size of their queue.
            request.user?._id === tag.owner
                ? request.server.repository.tagRequests.countPending(tag._id)
                : Promise.resolve(undefined),
            request.server.repository.users.findById(tag.owner),
        ]);

        return response
            .code(200)
            .send(serializeTag(reconciled, { pendingRequests, ownerUser }));
    },
};
