import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireOwnedOrModeratedTag, SNOWFLAKE_PARAM } from "../types";
import { disband } from "../service";
import { webhook } from "@utils";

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
        const { tag, viaModerator } = await requireOwnedOrModeratedTag(
            request,
            request.params.id,
        );

        // A moderator disbanding someone else's tag is an override worth a
        // record; the owner disbanding their own is routine and unlogged.
        if (viaModerator) {
            const owner = await request.server.repository.users.findById(
                tag.owner,
            );
            if (owner) {
                webhook.moderation
                    .tagDisband({ moderator: request.user!, tag, owner })
                    .catch(() => {});
            }
        }

        await disband(request.server, tag, request.user!.id, viaModerator);

        return response.code(204).send();
    },
};
