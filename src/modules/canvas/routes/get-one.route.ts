import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { placementTime } from "../types";

export const getOne: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { x?: number; y?: number; id?: number } }
> = {
    method: "GET",
    url: "/",
    schema: {
        querystring: {
            oneOf: [
                {
                    type: "object",
                    properties: {
                        x: { type: "integer" },
                        y: { type: "integer" },
                    },
                    required: ["x", "y"],
                    additionalProperties: false,
                },
                {
                    type: "object",
                    properties: {
                        id: { type: "integer" },
                    },
                    required: ["id"],
                    additionalProperties: false,
                },
            ],
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        let point;
        if (request.query.id === undefined)
            point = request.server.canvas.startPoint({
                x: request.query.x!,
                y: request.query.y!,
            });
        else point = request.query.id;

        const pixel = request.server.canvas.getPixel(point);
        if (!pixel) throw new EntityNotFoundError("pixel");

        const placed = placementTime(pixel.placedAt);

        const author =
            pixel.author &&
            (await request.server.repository.users.findById(pixel.author));
        const tag =
            pixel.tag &&
            (await request.server.repository.tags.findById(pixel.tag));

        return response.code(200).send({
            ...(request.query.id === undefined
                ? { x: request.query.x, y: request.query.y }
                : { id: request.query.id }),
            author: author && {
                _id: author._id,
                username: author.username,
                role: author.role,
            },
            /* Projected rather than passed through: the tag document carries
             * ownership and membership fields that have no business on a public
             * pixel lookup. */
            tag: tag && { _id: tag._id, name: tag.name, colour: tag.colour },
            color: request.server.canvas.getColor(point),
            /* Numbers, not Dates: the preSerialization hook turns Dates into
             * epoch ms anyway, so the two are wire-identical. `placedAtExact`
             * is false when the time is only an upper bound - a pixel that came
             * back from a canvas-expansion keyframe is known to predate it but
             * not when it was actually painted. */
            placedAt: placed?.at ?? null,
            placedAtExact: placed?.exact ?? false,
        });
    },
};
