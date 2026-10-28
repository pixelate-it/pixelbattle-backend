import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { InvalidGameStateError, InvalidScheduleError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { config } from "@core/config";
import { resolveModeConfigs } from "@modules/modes";
import { GameStatus, MAX_TIMESTAMP } from "../entity";
import type { GameEdit } from "../service";
import { serializeGame } from "./serialize";
import { assertNotPast } from "./past";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

interface Body {
    name?: string;
    cooldown?: number;
    tagsEnabled?: boolean;
    startsAt?: number;
    endsAt?: number | null;
    modes?: { id: string; config?: Record<string, unknown> }[];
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
                        SNOWFLAKE_PARAM,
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
                modes: {
                    type: "array",
                    maxItems: config.modes.maxPerGame,
                    items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["id"],
                        properties: {
                            id: { type: "string", minLength: 1, maxLength: 32 },
                            // See post.route.ts: left open here on purpose.
                            config: { type: "object" },
                        },
                    },
                },
                startsAt: {
                    type: "integer",
                    minimum: 0,
                    maximum: MAX_TIMESTAMP,
                },
                // `nullable` rather than a oneOf - see post.route.ts.
                endsAt: {
                    type: "integer",
                    minimum: 0,
                    maximum: MAX_TIMESTAMP,
                    nullable: true,
                },
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { server } = request;

        const game =
            request.params.id === "current"
                ? server.game
                : await server.repository.games.findById(
                      BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        const { startsAt, endsAt, modes, ...rest } = request.body;

        if (startsAt !== undefined && game.status !== GameStatus.Scheduled) {
            throw new InvalidGameStateError(
                "Only a scheduled game can be moved to a different start time",
            );
        }

        /* Only before it starts. `onStart` has already run for a live season
         * and any mode holding state derived it from a canvas that is now
         * halfway through - switching the rules underneath that turns the art
         * into something nobody chose. Stopping a mode on a live season is a
         * separate, deliberate operation. */
        if (modes !== undefined && game.status !== GameStatus.Scheduled) {
            throw new InvalidGameStateError(
                "Only a scheduled game can have its modes changed",
            );
        }

        const changes: GameEdit = { ...rest };
        if (modes !== undefined) changes.modes = resolveModeConfigs(modes);
        if (startsAt !== undefined) {
            assertNotPast(startsAt);
            changes.startsAt = new Date(startsAt);
        }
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
            startsAt !== undefined || modes !== undefined
                ? GameStatus.Scheduled
                : undefined,
        );

        /* Null also when the scheduler is starting this game right now, which
         * an edit with no start time in it can only have lost to. */
        if (!updated) {
            throw new InvalidGameStateError(
                startsAt !== undefined || modes !== undefined
                    ? "Only a scheduled game can be moved to a different start time"
                    : "The game is starting right now; try again",
            );
        }

        return response.code(200).send(serializeGame(updated));
    },
};
