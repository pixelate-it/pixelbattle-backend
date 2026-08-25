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
    /** Pixels the plan covers - restored if `apply`, counted if not. */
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
     * revert against one delta and half against the next. */
    await canvas.exclusive(async () => {
        for (const pixel of plan.restore) {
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
        }
    });

    /* A revert can hand pixels back to a player, or blank them - either way a
     * mode tracking the canvas needs to know they moved. */
    app.modes?.notify(
        new Set(plan.restore.map((pixel) => pack(pixel.x, pixel.y))),
    );

    for (const pixels of chunk(plan.restore, BROADCAST_CHUNK)) {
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

    return { pixels: plan.restore.length, applied: true };
}
