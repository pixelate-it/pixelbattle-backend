import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { clients } from "@core/websocket";
import { NotAllowedError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { Envelope } from "@proto";
import { webhook } from "@utils";
import { SOCKET_OPEN } from "@core/websocket/types";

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
            { _id: player._id },
            { $set: { banned: null } },
        );

        await request.server.repository.bans.updateOne(
            { _id: player.banned },
            { $set: { revokedBy: request.user!._id, revokedAt: new Date() } },
        );

        const ws = clients.auth.get(player._id);
        if (ws && ws.readyState === SOCKET_OPEN) {
            const message = Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: { user: {} },
            }).finish();

            ws.send(message);
        }

        webhook.moderation
            .unban({ moderator: request.user!, player })
            .catch(() => {});

        return response.code(204).send();
    },
};
