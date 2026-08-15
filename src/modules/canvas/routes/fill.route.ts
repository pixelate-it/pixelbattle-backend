import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { FillOutOfBoundsError, FillTooLargeError } from "../errors";
import { EndedError } from "@modules/game/errors";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game/entity";
import { Envelope } from "@proto";
import { getIpAddress, translate, webhook } from "@utils";
import { broadcast } from "@core/websocket";
import { pack } from "../coordinates";

const MAX_FILL_AREA = 4096;

export const fill: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    {
        Body: {
            startX: number;
            startY: number;
            endX: number;
            endY: number;
            color: number;
        };
    }
> = {
    method: "POST",
    url: "/fill",
    schema: {
        body: {
            type: "object",
            required: ["startX", "startY", "endX", "endY", "color"],
            additionalProperties: false,
            properties: {
                startX: { type: "integer", minimum: 0 },
                startY: { type: "integer", minimum: 0 },
                endX: { type: "integer", minimum: 1 },
                endY: { type: "integer", minimum: 1 },
                color: { type: "integer", minimum: 0, maximum: 0xffffff },
            },
        },
    },
    config: {
        rateLimit: {
            max: 10,
            timeWindow: "10s",
        },
    },
    async handler(request, response) {
        const { startX, startY, endX, endY, color } = request.body;
        const canvas = request.server.canvas;

        if (request.server.game.status !== GameStatus.Running)
            throw new EndedError();

        if (
            startX >= endX ||
            startY >= endY ||
            endX > canvas.width ||
            endY > canvas.height
        )
            throw new FillOutOfBoundsError();

        const area = (endX - startX) * (endY - startY);
        if (area > MAX_FILL_AREA) throw new FillTooLargeError(MAX_FILL_AREA);

        canvas.fillRegion(
            startX,
            startY,
            endX,
            endY,
            color,
            request.user!._id,
            /* Never tagged, whatever tag the moderator belongs to. A fill is a
             * moderation action - attributing a few thousand pixels to their
             * team in one request would hand it the tag war. */
            null,
        );

        /* A fill writes `author: null`, so as far as a mode is concerned these
         * pixels have just been released - which is right, and which it has to
         * be told about. */
        const filled = new Set<number>();
        for (let y = startY; y < endY; y++)
            for (let x = startX; x < endX; x++)
                filled.add(pack(x, y));

        request.server.modes?.notify(filled);

        request.server.log.info(
            {
                startX,
                startY,
                endX,
                endY,
                id: request.user!._id.toString(),
                nickname: request.user!.username,
                color: translate.string(color),
                ip: getIpAddress(request),
            },
            "canvas.fill",
        );

        broadcast(
            Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: {
                    fill: { startX, startY, endX, endY, color },
                },
            }).finish(),
        );

        webhook.moderation
            .fill({
                moderator: request.user!,
                startX,
                startY,
                endX,
                endY,
                color,
            })
            .catch(() => {});

        return response.code(200).send({ startX, startY, endX, endY, color });
    },
};
