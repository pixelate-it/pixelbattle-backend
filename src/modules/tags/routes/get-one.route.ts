import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { SNOWFLAKE_PARAM } from "../types";
import { TagDisbandedError } from "../errors";
import { TagJoinMode } from "../entity";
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
        /* Not `requireTag`: that collapses "never existed" and "disbanded"
         * into the same 404, which is right for every route that acts on a
         * tag but wrong here, where a disbanded id most often means a link
         * that used to work - the reader gets told which case it is instead
         * of a generic "couldn't load". */
        const found = await request.server.repository.tags.findById(
            BigInt(request.params.id),
        );

        if (!found) throw new EntityNotFoundError("tag");
        if (found.disbandedAt !== null) throw new TagDisbandedError(found.name);

        const tag = found;

        /* This route already has the tag in hand, so measuring the members
         * costs one extra count and repairs the cached figure everywhere else
         * reads it. That is the whole reason `memberCount` is allowed to be
         * advisory. */
        const reconciled = await reconcileMembers(request.server, tag);

        const [pendingRequests, ownerUser, own] = await Promise.all([
            // Only the owner has any use for the size of their queue.
            request.user?.id === tag.owner
                ? request.server.repository.tagRequests.countPending(tag.id)
                : Promise.resolve(undefined),
            request.server.repository.users.findById(tag.owner),
            /* And only a signed-in reader has an application of their own to
             * ask about. Skipped entirely for a request-free tag, where there
             * is no queue to be in. */
            request.user && tag.joinMode === TagJoinMode.Request
                ? request.server.repository.tagRequests.findPendingFor(
                      tag.id,
                      request.user.id,
                  )
                : Promise.resolve(null),
        ]);

        return response.code(200).send(
            serializeTag(reconciled, {
                pendingRequests,
                ownerUser,
                requested: request.user ? own !== null : undefined,
            }),
        );
    },
};
