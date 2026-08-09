import type { FastifyInstance } from "fastify";
import { chunk } from "es-toolkit";
import { config } from "@core/config";
import { Envelope } from "@proto";
import { broadcast } from "@utils";
import {
    RollbackAcrossExpansionError,
    RollbackTooLargeError,
} from "@core/errors/api";
import { planRollback } from "./rollback";
import { readRecordingEvents, recordingPath } from "./reader";
import { BROADCAST_CHUNK } from "./types";

export interface RevertOutcome {
    /** Pixels the plan covers - restored if `apply`, counted if not. */
    pixels: number;
    applied: boolean;
}

/**
 * Puts a set of pixels back to what they were at `since`, and tells everyone.
 *
 * The shared half of every revert there is: a moderator undoing one player, and
 * a mode being switched off with its damage undone. Both want the same three
 * steps - work out the prior state from the recording, write it under the
 * canvas lock, announce it - and the parts that differ (who to target, whether
 * to ban, what to log) stay with the caller.
 *
 * Throws rather than returning a failure: an expansion inside the window makes
 * the whole operation meaningless, not partially possible.
 */
export async function revertPixels(
    app: FastifyInstance,
    targets: Set<number>,
    since: number,
    filename: string,
    apply: boolean,
): Promise<RevertOutcome> {
    if (targets.size > config.moderation.rollback.maxPixels) {
        throw new RollbackTooLargeError(
            targets.size,
            config.moderation.rollback.maxPixels,
        );
    }

    const plan = targets.size
        ? await planRollback(
              readRecordingEvents(recordingPath(filename)),
              targets,
              since,
          )
        : { restore: [], expandedAfterCutoff: false };

    /* Ids are `y * width + x`, so a resize re-addresses every pixel: the live
     * canvas is in the new addressing and the state at the cutoff is in the
     * old one, and nothing on disk says which anchor was used. */
    if (plan.expandedAfterCutoff) throw new RollbackAcrossExpansionError(since);

    if (!apply) return { pixels: plan.restore.length, applied: false };

    const canvas = app.canvas;

    /* Under the canvas lock so a concurrent sync() cannot encode half the
     * revert against one delta and half against the next. */
    await canvas.exclusive(async () => {
        for (const pixel of plan.restore) {
            canvas.setPixel(
                {
                    id: pixel.id,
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
    app.modes?.notify(new Set(plan.restore.map((pixel) => pixel.id)));

    for (const pixels of chunk(plan.restore, BROADCAST_CHUNK)) {
        broadcast(
            Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: {
                    batch: {
                        pixels: pixels.map(({ id, color }) => ({ id, color })),
                    },
                },
            }).finish(),
        );
    }

    return { pixels: plan.restore.length, applied: true };
}
