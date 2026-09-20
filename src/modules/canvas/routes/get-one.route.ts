import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { MODE_MANIFESTS, type ModeId } from "@shared";
import { isSystemAuthor, SYSTEM_AUTHORS } from "@modules/modes";

/* What an unpainted pixel answers with. Frozen and shared: it is read and
 * never kept, and one object is cheaper than one per request for a canvas that
 * is mostly white. */
const BLANK = Object.freeze({
    author: null,
    tag: null,
    placedAt: null,
});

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
    { Querystring: { x: number; y: number } }
> = {
    method: "GET",
    url: "/",
    schema: {
        querystring: {
            type: "object",
            /* Signed, and the schema has to say so: a season expanded left or
             * up has artwork at negative coordinates, and an unsigned bound
             * here would 400 on exactly the pixels the expansion added. */
            properties: {
                x: { type: "integer" },
                y: { type: "integer" },
            },
            required: ["x", "y"],
            additionalProperties: false,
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

        /* The id form is gone from the query: a pixel is named by its
         * coordinates, and those are the ones a permalink carries. */
        const { x, y } = request.query;

        /* Bounds first, contents second: a pixel nobody has ever painted is a
         * real pixel that happens to be white, and `pixels` no longer stores
         * one. Only a coordinate off the canvas is a 404. */
        if (!canvas.contains(x, y)) throw new EntityNotFoundError("pixel");

        const pixel = canvas.getPixel(x, y) ?? BLANK;

        /* Read here, in the same synchronous turn as the bounds check and the
         * metadata, rather than down in the response object.
         *
         * `getColor` has no bounds check of its own - it trusts every caller to
         * have called `contains()` first - and `offsetOf` just computes
         * `(y - minY) * width + (x - minX)`. Down there it sat behind two
         * awaited repository lookups, long enough for a `relocates` mode's
         * `contract()` or an admin's `POST /game/expand` to move the window: the
         * index is then computed against the new one, so a column past the new
         * right edge reads a pixel one row down, and a coordinate off the buffer
         * entirely reads `undefined` per channel, which `<<`/`|` turn into 0 and
         * the response reports as black. Taken together with the metadata, the
         * whole answer describes one instant. */
        const color = canvas.getColor(x, y);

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
            /* One pair, echoed back as asked. There used to be a second one -
             * `canonicalX`/`canonicalY`, the same pixel named in the space the
             * season started in - because the first pair meant something
             * different either side of an expansion. It does not any more. */
            x,
            y,
            author: author && {
                id: author.id,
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
            tag: tag && { id: tag.id, name: tag.name, color: tag.color },
            color,
            /* A number, not a Date: the preSerialization hook turns Dates into
             * epoch ms anyway, so the two are wire-identical.
             *
             * There used to be a `placedAtExact` beside it, false when the time
             * was only an upper bound - what a pixel restated by an expansion
             * keyframe came back with. Keyframes are gone and nothing produces
             * a bound now, so a time is a time and null is all that is left to
             * say. */
            placedAt: pixel.placedAt,
        });
    },
};
