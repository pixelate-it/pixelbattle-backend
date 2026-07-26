import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    CanvasShrinkError,
    CanvasTooLargeError,
    InvalidGameStateError,
} from "@core/errors/api";
// Leaf import: the canvas barrel reaches back into this module.
import {
    CANVAS_ANCHORS,
    MAX_CANVAS_AREA,
    type CanvasAnchor,
} from "@modules/canvas/types";
import { GameStatus } from "../entity";
import { serializeGame } from "./serialize";

interface Body {
    width: number;
    height: number;
    anchor: CanvasAnchor;
}

/**
 * Grows the live canvas. `anchor` decides where the existing artwork sits in
 * the larger canvas, so a season can expand towards whichever side has room.
 */
export const expand: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: Body }
> = {
    method: "POST",
    url: "/expand",
    schema: {
        body: {
            type: "object",
            required: ["width", "height", "anchor"],
            additionalProperties: false,
            properties: {
                width: { type: "integer", minimum: 8, maximum: 4096 },
                height: { type: "integer", minimum: 8, maximum: 4096 },
                anchor: { type: "string", enum: [...CANVAS_ANCHORS] },
            },
        },
    },
    config: {
        rateLimit: {
            max: 1,
            timeWindow: "5s",
        },
    },
    async handler(request, response) {
        const { server } = request;
        const { width, height, anchor } = request.body;

        if (server.game.status !== GameStatus.Running) {
            throw new InvalidGameStateError(
                "Only a running game's canvas can be expanded",
            );
        }

        if (width < server.canvas.width || height < server.canvas.height)
            throw new CanvasShrinkError();

        if (width * height > MAX_CANVAS_AREA)
            throw new CanvasTooLargeError(MAX_CANVAS_AREA);

        if (width === server.canvas.width && height === server.canvas.height) {
            return response.code(200).send(serializeGame(server.game));
        }

        const updated = await server.games.expand(width, height, anchor);

        return response.code(200).send(serializeGame(updated));
    },
};
