import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { isModeId } from "@shared";
import { EntityNotFoundError } from "@core/errors/api";
import { UnknownModeError } from "@modules/modes/errors";
import type { ModeStopBehaviour } from "@modules/modes";
import { serializeGame } from "./serialize";

interface Query {
    behaviour: ModeStopBehaviour;
}

/**
 * Stops one mode on the season that is running right now.
 *
 * Moderator rather than Admin: this is the lever somebody reaches for while a
 * canvas is being eaten, and the people watching the canvas are moderators.
 * It can only ever stop a mode - see `GameService.disableMode`.
 *
 * `behaviour` is required and has no default. Every answer is defensible and
 * none is obviously safest, so making the caller name one is better than
 * picking for them: `freeze` leaves the mode's pixels owned by something no
 * longer running, `release` hands them back to nobody and is what leaves the
 * canvas in a state players can act on, and `revert` puts back what the mode
 * painted over - as far as the recording reaches, which is
 * `ROLLBACK_MAX_HOURS` and no further.
 */
export const disableMode: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: Query; Params: { id: string } }
> = {
    method: "DELETE",
    url: "/current/modes/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string", minLength: 1, maxLength: 32 } },
        },
        /* A query parameter rather than a body. A body on DELETE has no
         * defined semantics, and anything between the client and here is
         * within its rights to drop it - which, with cloudflared in front of
         * this, is a failure that would only ever show up in production. */
        querystring: {
            type: "object",
            required: ["behaviour"],
            additionalProperties: false,
            properties: {
                behaviour: {
                    type: "string",
                    enum: ["freeze", "release", "revert"],
                },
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
            request.query.behaviour,
        );

        /* Not on this season, or already stopped. Either way there is no such
         * running mode to act on. */
        if (!result) throw new EntityNotFoundError("mode");

        return response.send({
            game: serializeGame(result.game),
            reverted: result.reverted,
            released: result.released,
        });
    },
};
