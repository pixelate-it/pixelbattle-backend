import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { FillOutOfBoundsError, FillTooLargeError } from "../errors";
import { EndedError } from "@modules/game/errors";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game";
import { Envelope } from "@proto";
import { getIpAddress, translate, webhook } from "@utils";
import { broadcast } from "@core/websocket";
import { pack } from "../coordinates";
import { limit } from "@core/rate-limit";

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
            /* Unbounded integers on purpose: a coordinate is signed, and a
             * season expanded left or up keeps a good part of its canvas in
             * the negative. The floor of 0 that used to be here would refuse
             * exactly the area an expansion added. The real bounds are the
             * canvas' own window, checked below where it is known. */
            properties: {
                startX: { type: "integer" },
                startY: { type: "integer" },
                endX: { type: "integer" },
                endY: { type: "integer" },
                color: { type: "integer", minimum: 0, maximum: 0xffffff },
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { startX, startY, endX, endY, color } = request.body;
        const canvas = request.server.canvas;

        /* Against the canvas' window rather than its size: `end` is exclusive,
         * so the last fillable coordinate is one inside the far corner.
         *
         * A closure rather than a one-off `if`, because this has to be asked
         * twice: once here, so an obviously bad request is refused before it
         * takes a place in the canvas' queue, and again once the queue hands
         * this task control. The window is only a fact while the lock is
         * held - a `relocates` mode or another admin's `POST /game/expand`
         * can `contract()` in between - and `fillRegion`/`setPixel` have no
         * bounds check of their own by design. Handing them a stale
         * coordinate does not drop it: `offsetOf` still computes an index, so
         * a column just past the new right edge lands one row down and
         * silently repaints an unrelated pixel, while `pixels`/`changes` get
         * the original coordinate and the next flush writes a delta naming
         * one the canvas no longer covers. */
        const outOfBounds = () =>
            startX >= endX ||
            startY >= endY ||
            startX < canvas.minX ||
            startY < canvas.minY ||
            endX > canvas.minX + canvas.width ||
            endY > canvas.minY + canvas.height;

        if (request.server.game.status !== GameStatus.Running)
            throw new EndedError();

        if (outOfBounds()) throw new FillOutOfBoundsError();

        const area = (endX - startX) * (endY - startY);
        if (area > MAX_FILL_AREA) throw new FillTooLargeError(MAX_FILL_AREA);

        /* fillRegion mutates the whole-canvas buffers the same way setPixel
         * does, but in one call rather than one per pixel - exclusive() is
         * what keeps a concurrent resize from reading or remapping a canvas
         * this write is still in the middle of. */
        await canvas.exclusive(async () => {
            /* Both checks again, now that the queue has handed this task
             * control and the canvas cannot move under it.
             *
             * The status one is not belt-and-braces: `GameService.end()` seals
             * the recording inside this same lock, so a fill queued behind it
             * runs against a canvas whose file handle is already null.
             * `fillRegion` would apply happily, every client would see it, and
             * the next flush would drop the delta - the fill visible on a
             * finished season that its own archive, footer checksum and season
             * stats never saw. `GameService.resizeCanvas` re-checks in the same
             * place for the same reason.
             *
             * `writable` too: `end()` seals before its status write, and if
             * that write fails the status stays Running over a sealed file
             * until the tick's retry - see `pixel.op.ts`'s same check. */
            if (
                request.server.game.status !== GameStatus.Running ||
                (canvas.recording && !canvas.recording.writable)
            )
                throw new EndedError();

            if (outOfBounds()) throw new FillOutOfBoundsError();

            canvas.fillRegion(
                startX,
                startY,
                endX,
                endY,
                color,
                /* Never attributed to the moderator who ran it, for the same
                 * reason the tag below is never theirs either: a fill is a
                 * moderation action, not a placement, and crediting a few
                 * thousand pixels to one account would inflate their own
                 * stats and - since a moderator's id is not a system author -
                 * count as real holding toward a mode's own census(). This is
                 * what lets modes.notify() below read these pixels as
                 * released. */
                null,
                /* Never tagged, whatever tag the moderator belongs to. A fill
                 * is a moderation action - attributing a few thousand pixels
                 * to their team in one request would hand it the tag war. */
                null,
            );
        });

        /* A fill writes `author: null`, so as far as a mode is concerned these
         * pixels have just been released - which is right, and which it has to
         * be told about. */
        const filled = new Set<number>();
        for (let y = startY; y < endY; y++)
            for (let x = startX; x < endX; x++) {
                filled.add(pack(x, y));
                // Ownership only, never a placement - see recordSystemWrite's
                // own note on why a fill still has to move this map.
                request.server.stats?.live.recordSystemWrite(null, x, y);
            }

        request.server.modes?.notify(filled);

        request.server.log.info(
            {
                startX,
                startY,
                endX,
                endY,
                id: request.user!.id.toString(),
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
