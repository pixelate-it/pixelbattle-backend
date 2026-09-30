import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { BanChangedError, NotAllowedError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { webhook } from "@utils";
import { notifyBanChange } from "../notify";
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
            properties: {
                id: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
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

        if (!player.banned) {
            return response.code(204).send();
        }

        if (player.role >= request.user!.role) throw new NotAllowedError(id);

        /* Conditional on the ban read above still being the one the player
         * points at, the same way `BanService.expire()` clears it. Between that
         * read and this write another moderator can issue a fresh ban - which
         * `POST /bans` allows once the old one's `until` has passed - and an
         * unconditional clear then nulls the pointer to the *live* ban,
         * unbanning the player while that ban's row still reads as active. */
        const cleared = await request.server.repository.users.updateOne(
            { id: player.id, banned: player.banned },
            { banned: null },
        );

        if (!cleared) throw new BanChangedError(id);

        await request.server.repository.bans.updateOne(
            { id: player.banned },
            { revokedBy: request.user!.id, revokedAt: new Date() },
        );

        notifyBanChange(player.id, null);

        webhook.moderation
            .unban({ moderator: request.user!, player })
            .catch(() => {});

        return response.code(204).send();
    },
};
