import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    EntityNotFoundError,
    InvalidGameStateError,
    InvalidScheduleError,
} from "@core/errors/api";
import { GameStatus, MAX_TIMESTAMP } from "../entity";
import type { GameEdit } from "../service";
import { serializeGame } from "./serialize";

interface Body {
    name?: string;
    cooldown?: number;
    tagsEnabled?: boolean;
    startsAt?: number;
    endsAt?: number | null;
}

export const patch: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Body: Body }
> = {
    method: "PATCH",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    oneOf: [
                        { type: "string", const: "current" },
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$",
                        },
                    ],
                },
            },
        },
        body: {
            type: "object",
            additionalProperties: false,
            minProperties: 1,
            properties: {
                name: { type: "string", minLength: 1, maxLength: 32 },
                cooldown: { type: "integer", minimum: 100, maximum: 60000 },
                tagsEnabled: { type: "boolean" },
                startsAt: {
                    type: "integer",
                    minimum: 0,
                    maximum: MAX_TIMESTAMP,
                },
                endsAt: {
                    oneOf: [
                        {
                            type: "integer",
                            minimum: 0,
                            maximum: MAX_TIMESTAMP,
                        },
                        { type: "null" },
                    ],
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const { server } = request;

        const game =
            request.params.id === "current"
                ? server.game
                : await server.repository.games.findById(
                      BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        const { startsAt, endsAt, ...rest } = request.body;

        if (startsAt !== undefined && game.status !== GameStatus.Scheduled) {
            throw new InvalidGameStateError(
                "Only a scheduled game can be moved to a different start time",
            );
        }

        const changes: GameEdit = { ...rest };
        if (startsAt !== undefined) changes.startsAt = new Date(startsAt);
        if (endsAt !== undefined)
            changes.endsAt = endsAt === null ? null : new Date(endsAt);

        const resolvedStart = changes.startsAt ?? game.startsAt;
        const resolvedEnd =
            changes.endsAt !== undefined ? changes.endsAt : game.endsAt;

        if (resolvedEnd && resolvedEnd <= resolvedStart)
            throw new InvalidScheduleError("endsAt must be after startsAt");

        /* Moving the start time is only legal while the game is Scheduled, so
         * make the status part of the write rather than trusting the read
         * above - the scheduler can start it in between. */
        const updated = await server.games.edit(
            game,
            changes,
            startsAt !== undefined ? GameStatus.Scheduled : undefined,
        );

        if (!updated) {
            throw new InvalidGameStateError(
                "Only a scheduled game can be moved to a different start time",
            );
        }

        return response.code(200).send(serializeGame(updated));
    },
};
