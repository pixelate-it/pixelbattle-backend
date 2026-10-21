import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { BanChangedError, NotAllowedError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { webhook } from "@utils";
import { liftBan, revokeUnenforced } from "../issue";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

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
            properties: {
                id: SNOWFLAKE_PARAM,
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { id } = request.params;

        const player = await request.server.repository.users.findById(
            BigInt(id),
        );

        if (!player) throw new EntityNotFoundError("user");

        if (player.role >= request.user!.role) throw new NotAllowedError(id);

        if (!player.banned) {
            /* A lift whose revoke failed leaves the row live with nothing
             * pointing at it; this retry is what finishes it. */
            await revokeUnenforced(request.server, player, request.user!.id);

            return response.code(204).send();
        }

        /* Conditional on the ban read above still being the one the player
         * points at, the same way `BanService.expire()` clears it. Between that
         * read and this write another moderator can issue a fresh ban - which
         * `POST /bans` allows once the old one's `until` has passed - and an
         * unconditional clear then nulls the pointer to the *live* ban,
         * unbanning the player while that ban's row still reads as active. */
        const lifted = await liftBan(
            request.server,
            player.id,
            player.banned,
            request.user!.id,
        );

        if (!lifted) throw new BanChangedError(id);

        webhook.moderation
            .unban({ moderator: request.user!, player })
            .catch(() => {});

        return response.code(204).send();
    },
};
