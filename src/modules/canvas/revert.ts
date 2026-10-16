import type { FastifyInstance } from "fastify";
import { chunk } from "es-toolkit";
import { config } from "@core/config";
import { Envelope } from "@proto";
import { broadcast } from "@core/websocket";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game/entity";
import {
    RollbackRecordingChangedError,
    RollbackRecordingDefectError,
    RollbackTooLargeError,
} from "./errors";
import { planRollback } from "./rollback";
import { readRecordingEvents, recordingPath } from "./reader";
import { BROADCAST_CHUNK } from "./types";
import { pack } from "./coordinates";
import type { CanvasService } from "./service";

export interface RevertOptions {
    /**
     * Rewrite the recording without the offender's placements, rather than
     * appending the repair on top of them.
     *
     * Asked for rather than assumed: this is the one operation here that
     * edits the season's archive, and the season's timelapse stops showing
     * that the artwork was ever there - a new caller should have to decide
     * that, not inherit it. Both callers today do opt in - a moderator
     * reverting a vandal, and a mode switched off with `behaviour=revert`,
     * whose append-only repair left its placements in the log for the heat
     * map and the season stats to go on counting. The price is the same for
     * both: the timelapse loses the reverted work, and each compaction keeps
     * a full `.pre-rollback-*` copy of the season's file beside it.
     */
    compact?: boolean;
}

export interface RevertOutcome {
    /**
     * Pixels the plan covers when only counting; pixels actually written when
     * `apply` ran - the two can differ, since a write is skipped wherever the
     * canvas no longer matches what the plan observed there.
     */
    pixels: number;
    applied: boolean;
    /**
     * Placements the recording was rewritten without, or null when it was left
     * as an append-only log.
     *
     * Worth reporting rather than assuming: a season whose `RecordingService`
     * is not the one holding this file - a document naming a recording nothing
     * is appending to - can still be planned against and written to the canvas,
     * but there is no writer to rewrite anything, and a revert that silently
     * stayed append-only would be the old bug wearing the new name.
     */
    removed: number | null;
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
    options: RevertOptions = {},
): Promise<RevertOutcome> {
    const { compact = false } = options;
    const canvas = app.canvas;

    /* The writer for this very file, or nothing. `filename` can come off the
     * game document, which names a recording this process may not be the one
     * appending to - and rewriting a file somebody else holds open is how two
     * writers end up with two different seasons. */
    const recording =
        canvas.recording?.filename === filename ? canvas.recording : null;

    /**
     * `written` is every coordinate a player has placed on since this revert
     * began - see `run` below for why the plan cannot see those itself.
     */
    const execute = async (
        watch: ReturnType<CanvasService["watchWrites"]>,
    ): Promise<RevertOutcome> => {
        const written = watch.keys;

        /* The replay reads the file, so everything placed since the last
         * flush has to be in it - otherwise the last few seconds of ordinary
         * play read as differences to undo. Taken under the lock the writes
         * will use, so nothing can slip in between. */
        const until = await canvas.exclusive(async () => {
            await canvas.flush();

            /* The watch began before this lock was granted, so it also holds
             * writes the flush just put in the file below `until`. Those the
             * plan sees, and an offender's among them `compact()` removes -
             * left in `written`, the restore skipped them as a player's later
             * placement, and the offender's pixel stayed on the canvas while
             * the file no longer had it. */
            watch.rebase();

            /* Where the plan is about to be computed against. A `sync()` can
             * land between here and the compaction, and what it appends is a
             * placement the plan never saw - see `RecordingService.compact`. */
            return recording?.length ?? 0;
        });

        const plan = await planRollback(
            readRecordingEvents(recordingPath(filename), {
                /* The same offset `compact()` filters below, and for the same
                 * reason: the plan and the rewrite have to describe one set of
                 * bytes. Without it the replay runs to whatever EOF happens to
                 * be by the time the stream gets there, so a `sync()` landing
                 * during it hands the plan a placement `compact()` then copies
                 * through verbatim - reverted on the canvas, still in the file,
                 * and back on screen after the next restart.
                 *
                 * Only when this process is the writer. With no `recording`
                 * for this file nothing here can append to it, `until` is 0,
                 * and EOF is the honest bound. */
                end: recording ? until : undefined,
                /* A silently truncated replay here misses whatever the
                 * offender placed past the defect - the plan would revert
                 * less than the moderator asked for and say nothing about
                 * it. Thrown rather than logged, matching compact()'s own
                 * refusal to rewrite the archive past a defect it can't
                 * see past. */
                onDefect: (defect, detail) => {
                    throw new RollbackRecordingDefectError(defect, detail);
                },
            }),
            offender,
            since,
            canvas,
            config.moderation.rollback.maxPixels,
        );

        /* Without the coordinates somebody has placed on since this began.
         *
         * The plan is a replay of the file up to `until`, and it ends - after
         * seconds, on a real season - by comparing the live canvas with what
         * that replay says should be there. A placement made in between is in
         * the live canvas and nowhere in the replay, so it reads as one more
         * difference to undo; and because the plan records what the canvas
         * showed when the comparison was made, the write-side check
         * (`observed`) finds it unchanged and lets the old state through over
         * it. Which coordinates that hits is not random: while a moderator
         * rolls a vandal back, players are repainting the vandalised pixels.
         *
         * Skipped rather than reconciled - the player's placement is newer
         * than anything the plan knows, so it is the one that stands. */
        const restore = plan.restore.filter(
            (pixel) => !written.has(pack(pixel.x, pixel.y)),
        );

        if (restore.length > config.moderation.rollback.maxPixels) {
            throw new RollbackTooLargeError(
                restore.length,
                config.moderation.rollback.maxPixels,
            );
        }

        if (!apply)
            return {
                pixels: restore.length,
                applied: false,
                removed: null,
            };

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
        const applied: typeof restore = [];
        let removed: number | null = null;

        await canvas.exclusive(async () => {
            /* First, and inside the lock, because everything below depends on
             * having succeeded: the canvas writes that follow are not recorded -
             * the rewritten file already describes their result - so a compaction
             * that threw after them would leave a canvas the recording disagrees
             * with, and only a restart would say so.
             *
             * Nothing can append while this runs: `sync()` takes this same lock.
             * Placements carry on into `canvas.changes` untouched, so what a long
             * rewrite costs is a later flush, not a frozen game. */
            /* Unconditionally, and before anything is written.
             *
             * `planRollback` above ran unlocked for as long as the replay took
             * - seconds on a real season - and `GameService.end()`/`start()`
             * take this same lock, so the season can have finished and the next
             * one begun underneath it. Then these coordinates name a canvas
             * that no longer exists: `setPixel` paints the new season with the
             * old one's artwork, a delta credits an author who placed nothing
             * here, and `live.record()` counts it.
             *
             * `compact()` has always re-checked this, which is why only the
             * compacting path was safe - and a revert that does not compact,
             * a preview's plan or a file this process is not writing, needs
             * it here. Compared by
             * identity rather than by name so a revert against a file this
             * process never held (`recording === null`, replay-only, nothing to
             * append) still passes, while a `roll()` or a `finalize()` - both
             * of which clear `filename` - does not. */
            const live =
                canvas.recording?.filename === filename
                    ? canvas.recording
                    : null;

            if (live !== recording) throw new RollbackRecordingChangedError();

            /* And the season still has to be the running one. Identity alone
             * does not cover it: a season that merely *ended* under the replay
             * leaves `recording` null at both ends of the comparison (the entry
             * read already fell back to the game document's name), so the check
             * above sees nothing change while `finalize()` has closed the file.
             * The writes below would land on a sealed season - visible on the
             * frozen canvas, dropped by the next flush, gone on restart.
             *
             * `GameService.end()` flips the status inside this same lock, right
             * after sealing, which is what makes this question answerable here
             * at all. */
            if (app.game.status !== GameStatus.Running)
                throw new RollbackRecordingChangedError();

            if (compact && recording) {
                /* compact() invalidates any live ReplaySession itself, in the
                 * same synchronous turn as the rename that swaps the file -
                 * see its own note on why waiting until this call resolves
                 * left a window a mid-seek session could read through. */
                ({ removed } = await recording.compact(
                    offender,
                    since,
                    until,
                    filename,
                    plan.reaches,
                ));
            }

            for (const pixel of restore) {
                /* The plan is a replay of the whole recording and can be seconds
                 * stale by the time it gets here - long enough for a concurrent
                 * contract() to have cut the canvas. `getColor`/`setPixel` trust
                 * their caller to have checked `contains()` first, so a plan
                 * coordinate the canvas no longer covers has to be skipped here
                 * rather than read or written through a stale offset into the
                 * now-smaller buffer. */
                if (!canvas.contains(pixel.x, pixel.y)) continue;

                // Placed on since the check above, while this waited its turn.
                if (written.has(pack(pixel.x, pixel.y))) continue;

                const meta = canvas.getPixel(pixel.x, pixel.y);

                const stillMatchesPlan =
                    canvas.getColor(pixel.x, pixel.y) ===
                        pixel.observed.color &&
                    (meta?.author ?? null) === pixel.observed.author &&
                    (meta?.tag ?? null) === pixel.observed.tag;

                if (!stillMatchesPlan) continue;

                const write = {
                    x: pixel.x,
                    y: pixel.y,
                    color: pixel.color,
                    author: pixel.author,
                    tag: pixel.tag,
                };

                /* `restore` rather than `setPixel` once the file has been
                 * rewritten, because it is the write that does *not* mark the
                 * pixel dirty. The compacted recording already says the canvas
                 * looks like this; recording it again would append a delta
                 * crediting the restored author with a placement they never made -
                 * counted a second time by the season aggregation, and a second
                 * flush window against the heat map, which is most of what this
                 * whole exercise is trying to stop.
                 *
                 * Without a compaction the old behaviour is the right one: the
                 * file still holds the offender's work, so the repair has to be
                 * recorded or a restart undoes it. */
                if (removed === null) canvas.setPixel(write, pixel.placedAt);
                else canvas.restore(write, pixel.placedAt);

                applied.push(pixel);

                if (removed === null && pixel.author !== null) {
                    /* Uncompacted path: `setPixel` just marked this dirty, so
                     * it flushes as an ordinary delta crediting `pixel.author`
                     * - stats/aggregate.ts's season-end replay will read it
                     * back and count it as a genuine placement (and possibly
                     * a reclaim) toward that author's totals, the same as any
                     * other delta. `recordSystemWrite` alone never told the
                     * live mirror that, leaving it permanently disagreeing
                     * with the aggregate for this placement - `record()` here
                     * is what a real delta actually earns. */
                    app.stats?.live.record(
                        pixel.author,
                        pixel.x,
                        pixel.y,
                        pixel.color,
                        pixel.placedAt ?? Date.now(),
                    );
                } else {
                    // Ownership only, never a placement - either this went
                    // through `restore` (the compacted file already says the
                    // canvas looks like this; no delta will ever credit
                    // anyone for it) or there is no author to credit. The map
                    // still has to agree with what the canvas now shows, or
                    // the next real placement on this pixel reads its reclaim
                    // against a stale prior owner.
                    app.stats?.live.recordSystemWrite(
                        pixel.author,
                        pixel.x,
                        pixel.y,
                        pixel.placedAt ?? Date.now(),
                    );
                }
            }
        });

        /* A revert can hand pixels back to a player, or blank them - either
         * way a mode tracking the canvas needs to know they moved. */
        app.modes?.notify(
            new Set(applied.map((pixel) => pack(pixel.x, pixel.y))),
        );

        /* The heat map is cumulative and has no way down of its own, so
         * without this the artwork stays legible on heatmap.png until the
         * next restart - reverted pixels reading exactly as hot as the
         * vandalism that put them there. The plan knows how many flush
         * windows each coordinate owes to the placements the rewrite just
         * took out of the file, and taking exactly those off leaves the map
         * agreeing with what a replay of the rewritten recording counts.
         * Done after the writes rather than before: a plan that threw on the
         * way to applying must not have cooled the map on its own.
         *
         * Only when the file was rewritten. A revert that appended its repair
         * left the placements in the recording, so the next boot counts them
         * again - cooling the map here would have it warm back up on a
         * restart, and disagree with the log in the meantime.
         *
         * Per window, not per reverted pixel, because a count is per flush
         * window and not per placement: subtracting one from each coordinate
         * would be right only for an offender who painted it exactly once. */
        if (removed !== null) {
            app.stats?.live.subtractWindows(plan.omittedWindows());
            /* Every placement the rewrite removed is the offender's, so the
             * live total comes down by exactly that much. */
            app.stats?.live.forget(offender, removed);
        }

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

        return { pixels: applied.length, applied: true, removed };
    };

    /* Watches the canvas for the whole of the revert, from before the flush
     * that fixes `until` to after the last write. Not just the interval
     * between two locks: the plan is computed unlocked, from a file that stops
     * at `until`, and anything a player places from the moment that offset is
     * measured is invisible to it - see `execute`. Set up here, before either
     * lock is asked for, so nothing can fall between the two. */
    const run = async (): Promise<RevertOutcome> => {
        const watch = canvas.watchWrites();

        try {
            return await execute(watch);
        } finally {
            watch.stop();
        }
    };

    /* Every revert that will actually apply needs this: `compact()`
     * rewrites the file and moves every byte position after the point it
     * cuts, so a second rollback's `until` - and the plan built against it,
     * all computed unlocked, long before this point - would name a boundary
     * that no longer exists in the file by the time it is used, if another
     * compaction ran in between. Serialised end to end rather than only at
     * the final write, because the staleness is in the *plan*, not just the
     * write - see `RecordingService.exclusiveCompaction`.
     *
     * An append-only revert takes the ticket as well. It never rewrites the
     * file itself, but somebody else's compaction can - and its `until` and
     * its plan are computed unlocked just the same, so a compaction landing
     * in between left it reading the rewritten file up to an offset measured
     * in the old one. The reader stops cleanly at a bound it cannot reach, so
     * that was a plan short of the placements it should have undone, and
     * nothing said so. (No caller reverts append-only today - `revertMode`
     * compacts too - but the option is still there.)
     *
     * Gated on `apply`: a preview writes nothing, so a stale plan costs it
     * at most a count that is off by what the compaction removed. The route's own
     * rate limit exists because most calls *are* previews - a moderator's
     * hours slider firing one per drag - and every one of those queuing
     * behind an unrelated, multi-second real compaction (or behind each
     * other, when they could safely run in parallel) would turn an
     * interactive count into a stall for no correctness this buys. */
    return apply && recording ? recording.exclusiveCompaction(run) : run();
}
