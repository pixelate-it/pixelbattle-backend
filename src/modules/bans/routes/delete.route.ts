import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { NotAllowedError } from "../errors";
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

        await request.server.repository.users.updateOne(
            { id: player.id },
            { banned: null },
        );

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
