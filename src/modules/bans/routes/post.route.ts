import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    AlreadyBannedError,
    InvalidDateError,
    NotAllowedError,
} from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { issueBan } from "../issue";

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

        const ban = await issueBan(request.server, {
            player,
            moderator: request.user!,
            reason,
            until: until !== null ? new Date(until) : null,
        });

        return response.code(200).send(ban);
    },
};
