import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { clients } from "@core/app";
import {
    EntityNotFoundError,
    InvalidDateError,
    NotAllowedError,
    AlreadyBannedError,
} from "@core/errors/api";
import { Envelope } from "@proto";
import { webhook } from "@utils";

import Long from "long";

export const post: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: { id: string; reason: string; until: number | null } }
> = {
    method: "POST",
    url: "/",
    schema: {
        body: {
            type: "object",
            required: ["id", "reason"],
            properties: {
                id: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
                reason: {
                    type: "string",
                    minLength: 1,
                    maxLength: 255,
                    nullable: true,
                },
                until: {
                    type: "integer",
                    nullable: true,
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "3s",
        },
    },
    async handler(request, response) {
        const { id, reason = null, until = null } = request.body;

        if (id === request.user!._id.toString()) throw new NotAllowedError(id);
        if (until !== null && until < Date.now())
            throw new InvalidDateError(until ?? 0);

        const player = await request.server.repository.users.findById(
            BigInt(id),
        );

        if (!player) throw new EntityNotFoundError("user");
        if (player.role >= request.user!.role) throw new NotAllowedError(id);
        if (player.banned) {
            const ban = await request.server.repository.bans.findById(
                player.banned,
            );

            if (ban) {
                if (ban.until === null || ban.until > new Date())
                    throw new AlreadyBannedError(id, ban.until?.getTime() ?? 0);
            }
        }

        const ban = await request.server.repository.bans.create({
            player: player._id,
            moderator: request.user!._id,
            reason,
            until: until !== null ? new Date(until) : null,
        });

        await request.server.repository.users.updateOne(
            { _id: player._id },
            {
                $set: { banned: ban._id },
            },
        );

        const ws = clients.auth.get(player._id);
        if (ws && ws.readyState === ws.OPEN) {
            const message = Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: { user: { banned: Long.fromBigInt(ban._id) } },
            }).finish();

            ws.send(message);
        }

        webhook.moderation
            .ban({ moderator: request.user!, player, ban })
            .catch(() => {});

        return response.code(200).send(ban);
    },
};
