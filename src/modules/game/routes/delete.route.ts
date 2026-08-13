import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { InvalidGameStateError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "../entity";
import { serializeGame } from "./serialize";

/**
 * Cancels a scheduled game. Games that already ran are kept - their recording
 * and canvas are history, not something to delete.
 */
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
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const game = await request.server.repository.games.findById(
            BigInt(request.params.id),
        );

        if (!game) throw new EntityNotFoundError("game");

        if (game.status !== GameStatus.Scheduled) {
            throw new InvalidGameStateError(
                "Only a scheduled game can be cancelled",
            );
        }

        /* Null means the scheduler started it between the read above and the
         * write - the check-then-act window is small, not absent. */
        const cancelled = await request.server.games.cancel(game);

        if (!cancelled) {
            throw new InvalidGameStateError(
                "Only a scheduled game can be cancelled",
            );
        }

        return response.code(200).send(serializeGame(cancelled));
    },
};
