import type { FastifyInstance } from "fastify";
import { chunk } from "es-toolkit";
import { config } from "@core/config";
import { Envelope } from "@proto";
import { broadcast } from "@core/websocket";
import { RollbackTooLargeError } from "./errors";
import { planRollback } from "./rollback";
import { readRecordingEvents, recordingPath } from "./reader";
import { BROADCAST_CHUNK } from "./types";
import { pack } from "./coordinates";

export interface RevertOutcome {
    /**
     * Pixels the plan covers when only counting; pixels actually written when
     * `apply` ran - the two can differ, since a write is skipped wherever the
     * canvas no longer matches what the plan observed there.
     */
    pixels: number;
    applied: boolean;
}

/**
 * Rebuilds the canvas without one author's recent work, and tells everyone.
 *
 * The shared half of every revert there is: a moderator undoing one player, and
 * a mode being switched off with its damage undone. Both want the same three
 * steps - replay the recording without them, write the difference under the
 * canvas lock, announce it - and the parts that differ (whether to ban, what to
 * log) stay with the caller.
 *
 * Throws rather than returning a failure when the plan is too large to be a
 * moderation action: a partial revert is a worse outcome than none.
 */
export async function revertPixels(
    app: FastifyInstance,
    offender: bigint,
    since: number,
    filename: string,
    apply: boolean,
): Promise<RevertOutcome> {
    const canvas = app.canvas;

    /* The replay reads the file, so everything placed since the last flush has
     * to be in it - otherwise the last few seconds of ordinary play read as
     * differences to undo. Taken under the lock the writes will use, so
     * nothing can slip in between. */
    await canvas.exclusive(() => canvas.flush());

    const plan = await planRollback(
        readRecordingEvents(recordingPath(filename)),
        offender,
        since,
        canvas,
    );

    if (plan.restore.length > config.moderation.rollback.maxPixels) {
        throw new RollbackTooLargeError(
            plan.restore.length,
            config.moderation.rollback.maxPixels,
        );
    }

    if (!apply) return { pixels: plan.restore.length, applied: false };

    /* Under the canvas lock so a concurrent sync() cannot encode half the
     * revert against one delta and half against the next.
     *
     * The plan itself is minutes stale by the time it gets here - it comes
     * from a replay of the whole recording - so every write is guarded by
     * comparing the canvas' *current* state against what the plan observed
     * when it found this difference. A mismatch means a real player placed
     * on this coordinate after the plan was built and before this write
     * runs; writing over that would silently erase a legitimate placement in
     * the offender's name, which is the opposite of what a rollback is for.
     */
    const applied: typeof plan.restore = [];

    await canvas.exclusive(async () => {
        for (const pixel of plan.restore) {
            /* The plan is a replay of the whole recording and can be seconds
             * stale by the time it gets here - long enough for a concurrent
             * contract() to have cut the canvas. `getColor`/`setPixel` trust
             * their caller to have checked `contains()` first, so a plan
             * coordinate the canvas no longer covers has to be skipped here
             * rather than read or written through a stale offset into the
             * now-smaller buffer. */
            if (!canvas.contains(pixel.x, pixel.y)) continue;

            const meta = canvas.getPixel(pixel.x, pixel.y);

            const stillMatchesPlan =
                canvas.getColor(pixel.x, pixel.y) === pixel.observed.color &&
                (meta?.author ?? null) === pixel.observed.author &&
                (meta?.tag ?? null) === pixel.observed.tag;

            if (!stillMatchesPlan) continue;

            canvas.setPixel(
                {
                    x: pixel.x,
                    y: pixel.y,
                    color: pixel.color,
                    author: pixel.author,
                    tag: pixel.tag,
                },
                pixel.placedAt,
            );

            applied.push(pixel);

            // Ownership only, never a placement - a restore is not the
            // returned author placing again, but the map still has to agree
            // with what the canvas now shows, or the next real placement on
            // this pixel reads its reclaim against a stale prior owner.
            app.stats?.live.recordSystemWrite(
                pixel.author,
                pixel.x,
                pixel.y,
                pixel.placedAt ?? Date.now(),
            );
        }
    });

    /* A revert can hand pixels back to a player, or blank them - either way a
     * mode tracking the canvas needs to know they moved. */
    app.modes?.notify(new Set(applied.map((pixel) => pack(pixel.x, pixel.y))));

    for (const pixels of chunk(applied, BROADCAST_CHUNK)) {
        broadcast(
            Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: {
                    batch: {
                        pixels: pixels.map(({ x, y, color }) => ({
                            x,
                            y,
                            color,
                        })),
                    },
                },
            }).finish(),
        );
    }

    return { pixels: applied.length, applied: true };
}
