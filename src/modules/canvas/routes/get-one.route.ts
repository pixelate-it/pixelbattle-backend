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
        const canvas = request.server.canvas;

        let point;
        if (request.query.id === undefined)
            point = canvas.startPoint({
                x: request.query.x!,
                y: request.query.y!,
            });
        else point = request.query.id;

        const pixel = canvas.getPixel(point);
        if (!pixel) throw new EntityNotFoundError("pixel");

        /* The address that survives an expansion. A local (x, y) is a position
         * in the current buffer, and an expansion anchored anywhere but
         * top-left re-addresses every pixel on the canvas without moving any
         * of the art - so a permalink has to be canonical. Signed: anything
         * painted into space an expansion added on the left or top sits before
         * the origin. */
        const canonical = canvas.toCanonical(canvas.startPointXY(point));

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
            canonicalX: canonical.x,
            canonicalY: canonical.y,
            author: author && {
                _id: author._id,
                username: author.username,
                role: author.role,
            },
            /* Projected rather than passed through: the tag document carries
             * ownership and membership fields that have no business on a public
             * pixel lookup. */
            tag: tag && { _id: tag._id, name: tag.name, color: tag.color },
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
