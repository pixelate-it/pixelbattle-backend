import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { isModeId } from "@shared";
import { InvalidGameStateError, UnknownModeError } from "@core/errors/api";
import { resolveModeConfigs } from "@modules/modes";
import { serializeGame } from "./serialize";

interface Body {
    config?: Record<string, unknown>;
}

/**
 * Switches a mode on for the season that is running - adding one it never
 * declared, or starting one again after it was stopped.
 *
 * Admin rather than Moderator, unlike the matching stop. Stopping a mode is
 * what somebody reaches for while a canvas is being eaten and wants to be
 * within reach; starting one changes the rules under everybody playing, which
 * is a decision about the season rather than a response to an incident.
 *
 * Note what resuming means depends on how the mode was stopped: after `freeze`
 * its pixels are still its own and it carries on, after `release` they belong
 * to nobody and it effectively begins again.
 */
export const enableMode: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: Body; Params: { id: string } }
> = {
    method: "PUT",
    url: "/current/modes/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string", minLength: 1, maxLength: 32 } },
        },
        body: {
            type: "object",
            additionalProperties: false,
            properties: {
                /* Left open here and checked against the mode's own schema in
                 * the handler - see post.route.ts. Absent keeps whatever the
                 * mode was configured with, or its defaults if it is new. */
                config: { type: "object" },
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

        const game = await request.server.games.enableMode(
            id,
            request.body?.config,
            resolveModeConfigs,
        );

        if (!game)
            throw new InvalidGameStateError(
                "Only a running game can have a mode switched on",
            );

        return response.send(serializeGame(game));
    },
};
