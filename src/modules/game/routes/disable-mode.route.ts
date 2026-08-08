import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { isModeId } from "@shared";
import { EntityNotFoundError, UnknownModeError } from "@core/errors/api";
import { serializeGame } from "./serialize";

interface Body {
    behaviour: "freeze" | "release";
}

/**
 * Stops one mode on the season that is running right now.
 *
 * Moderator rather than Admin: this is the lever somebody reaches for while a
 * canvas is being eaten, and the people watching the canvas are moderators.
 * It can only ever stop a mode - see `GameService.disableMode`.
 *
 * `behaviour` is required and has no default. Both answers are defensible and
 * neither is obviously safer, so making the caller name one is better than
 * picking for them: `freeze` leaves the mode's pixels owned by something no
 * longer running, `release` hands them back to nobody and is what leaves the
 * canvas in a state players can act on.
 */
export const disableMode: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: Body; Params: { id: string } }
> = {
    method: "DELETE",
    url: "/current/modes/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string", minLength: 1, maxLength: 32 } },
        },
        body: {
            type: "object",
            required: ["behaviour"],
            additionalProperties: false,
            properties: {
                behaviour: { type: "string", enum: ["freeze", "release"] },
            },
        },
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "5s",
        },
    },
    async handler(request, response) {
        const { id } = request.params;
        if (!isModeId(id)) throw new UnknownModeError(id);

        const result = await request.server.games.disableMode(
            id,
            request.body.behaviour,
        );

        /* Not on this season, or already stopped. Either way there is no such
         * running mode to act on. */
        if (!result) throw new EntityNotFoundError("mode");

        return response.send({
            game: serializeGame(result.game),
            released: result.released,
        });
    },
};
