import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";

/* What an unpainted pixel answers with. Frozen and shared: it is read and
 * never kept, and one object is cheaper than one per request for a canvas that
 * is mostly white. */
const BLANK = Object.freeze({
    author: null,
    tag: null,
    placedAt: null,
});
import { MODE_MANIFESTS, type ModeId } from "@shared";
import { isSystemAuthor, SYSTEM_AUTHORS } from "@modules/modes/authors";
import { placementTime } from "../types";

/** The manifest behind a reserved author id, if this build still has one. */
function modeFor(author: bigint | null) {
    const id = (Object.keys(SYSTEM_AUTHORS) as ModeId[]).find(
        (mode) =>
            SYSTEM_AUTHORS[mode as keyof typeof SYSTEM_AUTHORS] === author,
    );

    /* A retired mode keeps its reserved id but loses its manifest, and the
     * pixels it painted outlive it in the recording. Nothing to name, so the
     * pixel reads as unauthored - which it now effectively is. */
    return id ? (MODE_MANIFESTS[id] ?? null) : null;
}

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

        /* Bounds first, contents second: a pixel nobody has ever painted is a
         * real pixel that happens to be white, and `pixels` no longer stores
         * one. Only an id off the canvas is a 404. */
        if (!canvas.contains(point)) throw new EntityNotFoundError("pixel");

        const pixel = canvas.getPixel(point) ?? BLANK;

        /* The address that survives an expansion. A local (x, y) is a position
         * in the current buffer, and an expansion anchored anywhere but
         * top-left re-addresses every pixel on the canvas without moving any
         * of the art - so a permalink has to be canonical. Signed: anything
         * painted into space an expansion added on the left or top sits before
         * the origin. */
        const canonical = canvas.toCanonical(canvas.startPointXY(point));

        const placed = placementTime(pixel.placedAt);

        /* A mode's pixels carry a reserved author that is not a user, so the
         * lookup would come back empty and the pixel would read as having no
         * author at all - which is what a moderator fill looks like, and a
         * different thing entirely. Named instead, from the same manifest the
         * client builds its panel from. */
        const mode = isSystemAuthor(pixel.author)
            ? modeFor(pixel.author)
            : null;

        const author =
            !mode &&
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
            /* Present instead of `author` when a game mode painted this.
             * Absent on every ordinary pixel, so a client that has never heard
             * of modes sees exactly what it saw before. */
            system: mode && {
                id: mode.id,
                name: mode.name,
                accent: mode.accent,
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
