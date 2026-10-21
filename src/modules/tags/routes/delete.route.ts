import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireOwnedOrModeratedTag } from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { disband } from "../service";
import { webhook } from "@utils";
import { limit } from "@core/rate-limit";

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
    config: { rateLimit: limit("sensitive") },
    async handler(request, response) {
        const { tag, viaModerator } = await requireOwnedOrModeratedTag(
            request,
            request.params.id,
        );

        await disband(request.server, tag, request.user!.id, viaModerator);

        /* A moderator disbanding someone else's tag is an override worth a
         * record; the owner disbanding their own is routine and unlogged.
         * After the disband, so a double click or a race with the owner -
         * which `disband` refuses - posts no record of something that did not
         * happen. */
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

        return response.code(204).send();
    },
};
