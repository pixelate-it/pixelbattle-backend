import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    AlreadyBannedError,
    InvalidDateError,
    NotAllowedError,
} from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { MAX_TIMESTAMP } from "@modules/game/entity";
import { issueBan, liveBan } from "../issue";
import { limit } from "@core/rate-limit";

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
                    /* Past this a `Date` is invalid, and Postgres refuses the
                     * NaN it serialises to - a typo'd digit was a 500. */
                    maximum: MAX_TIMESTAMP,
                },
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { id, reason = null, until = null } = request.body;

        if (id === request.user!.id.toString()) throw new NotAllowedError(id);
        if (until !== null && until < Date.now())
            throw new InvalidDateError(until ?? 0);

        const player = await request.server.repository.users.findById(
            BigInt(id),
        );

        if (!player) throw new EntityNotFoundError("user");
        if (player.role >= request.user!.role) throw new NotAllowedError(id);
        const current = await liveBan(request.server, player);
        if (current)
            throw new AlreadyBannedError(id, current.until?.getTime() ?? 0);

        const ban = await issueBan(request.server, {
            player,
            moderator: request.user!,
            reason,
            until: until !== null ? new Date(until) : null,
        });

        return response.code(200).send(ban);
    },
};
