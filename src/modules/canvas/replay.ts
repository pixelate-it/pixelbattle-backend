import sharp from "sharp";
import type { PixelData } from "@proto";
import {
    pixelPlacedAt,
    readRecording,
    recordingPath,
    toRecordingEvents,
} from "./reader";
import { SerialQueue, translate } from "@utils";
import { EntityNotFoundError, RateLimitError } from "@core/errors/api";
import {
    ReplayRecordingDefectError,
    ReplaySessionInvalidatedError,
} from "./errors";
import { isValidWindow } from "./coordinates";

/**
 * How many color snapshots to keep while scrubbing one recording.
 *
 * These are what make seeking *backwards* cheap. Without them every backward
 * step restarts the replay from byte 0, because the format has no periodic
 * keyframes - a byte offset on its own reconstructs nothing.
 *
 * Cost is 3 bytes per pixel each, so 8 snapshots of a canvas at the
 * MAX_CANVAS_AREA cap is ~36 MB. Small next to the ~212 MB the live canvas
 * already holds (BENCHMARKS.md section 2).
 */
const MAX_CHECKPOINTS = 8;

/** Minimum recording-time gap between snapshots, so they span the season. */
const CHECKPOINT_SPACING_MS = 60_000;

/** Rendered frames held per recording. Scrubbing revisits frames constantly. */
const MAX_FRAMES = 24;

const PNG_COMPRESSION = 6;

/**
 * How long history renders may take, per window - per caller, and over all of
 * them.
 *
 * A render is a replay, and a replay from byte 0 is seconds of the one JS
 * thread the game runs on (BENCHMARKS.md §1). Keeping a cursor per recording
 * is what makes a scrubber cheap, but only two are kept - so a caller cycling
 * through three finished seasons had every request open a fresh cursor and
 * replay a whole season, evicting everybody else's cursor on the way. The
 * route's per-address tier counts requests, not what they cost, and allowed
 * that at twenty a window.
 *
 * So the budget is time, not requests: a warm scrubber step costs a
 * millisecond and barely touches it, and what it bounds is exactly the cold
 * replays. Once one is spent, renders and new cursors are refused - which also
 * means nothing can be evicted - until the window moves on.
 *
 * **Per caller first**, so one address running out of budget is refused
 * without costing anybody else theirs. The caller is an address, not an
 * account: the route is public and an account is optional there, so keying
 * on one would only move the abuse to signed-out requests. **And a total
 * over everybody**, because a per-address budget alone bounds nothing about
 * the thread - an IPv6 prefix is as many addresses as anybody wants.
 */
const CALLER_BUDGET_MS = 5_000;
const TOTAL_BUDGET_MS = 30_000;
const RENDER_WINDOW_MS = 60_000;

/** Callers tracked before the idle ones are swept, so the map stays small. */
const CALLER_SWEEP_AT = 1024;

/** Durations of the renders one budget was charged, oldest first. */
class RenderCosts {
    private costs: { at: number; ms: number }[] = [];

    /** What is still inside the window, after dropping what has left it. */
    spent(now: number) {
        while (this.costs[0] && this.costs[0].at <= now - RENDER_WINDOW_MS)
            this.costs.shift();

        let total = 0;
        for (const cost of this.costs) total += cost.ms;
        return total;
    }

    /** When the oldest charge leaves the window, freeing budget up again. */
    freesAt(now: number) {
        return (this.costs[0]?.at ?? now) + RENDER_WINDOW_MS;
    }

    charge(at: number, ms: number) {
        this.costs.push({ at, ms });
    }
}

const totalCosts = new RenderCosts();
const callerCosts = new Map<string, RenderCosts>();

function refuse(freesAt: number, now: number): never {
    const seconds = Math.max(1, Math.ceil((freesAt - now) / 1000));
    throw new RateLimitError(
        `${seconds} ${seconds === 1 ? "second" : "seconds"}`,
    );
}

/**
 * Refuses a render when this caller's budget, or everybody's, is spent.
 *
 * `caller` is optional so a render with no request behind it (a test, a
 * future internal use) is held to the total alone.
 */
function assertRenderBudget(caller?: string, now = Date.now()) {
    const own = caller === undefined ? undefined : callerCosts.get(caller);
    if (own && own.spent(now) >= CALLER_BUDGET_MS)
        refuse(own.freesAt(now), now);

    if (totalCosts.spent(now) >= TOTAL_BUDGET_MS)
        refuse(totalCosts.freesAt(now), now);
}

function chargeRender(caller: string | undefined, at: number, ms: number) {
    totalCosts.charge(at, ms);
    if (caller === undefined) return;

    let own = callerCosts.get(caller);
    if (!own) {
        /* Swept on growth rather than on a timer: an entry only appears for
         * a render that actually ran, and the total budget bounds how many of
         * those there can be in a window. */
        if (callerCosts.size >= CALLER_SWEEP_AT)
            for (const [key, costs] of callerCosts)
                if (costs.spent(at) === 0) callerCosts.delete(key);

        own = new RenderCosts();
        callerCosts.set(caller, own);
    }

    own.charge(at, ms);
}

/** Test seam: forgets what every budget has been charged. */
export function resetRenderBudget() {
    callerCosts.clear();
    totalCosts.spent(Number.POSITIVE_INFINITY);
}

/** A rendered moment, and where on the plane its top-left pixel is. */
export interface ReplayFrame {
    png: Buffer;
    minX: number;
    minY: number;
}

interface Checkpoint {
    at: number;
    offset: number;
    width: number;
    height: number;
    minX: number;
    minY: number;
    colors: Uint8ClampedArray;
}

/**
 * A cursor over one recording, able to render the canvas as it looked at any
 * moment in it.
 *
 * Only colors are tracked - author and tag are what `RecordingService`
 * rebuilds for the *live* canvas, and an image needs neither. That keeps a
 * snapshot to a flat byte array instead of 1.5M objects.
 *
 * Seeking forward applies deltas from where the cursor already is. Seeking
 * backward rewinds to the newest checkpoint at or before the target first, so
 * the common case - dragging a scrubber - stays incremental in both
 * directions.
 */
export class ReplaySession {
    private colors = new Uint8ClampedArray(0);
    private width = 0;
    private height = 0;

    /* Where the canvas' top-left corner sits, in the coordinates the pixels
     * are named by. A rendered frame is a rectangle and has to be indexed by
     * row and column, so this is what turns one into the other. */
    private minX = 0;
    private minY = 0;

    /** Timestamp the cursor currently represents. */
    private at = 0;

    /** Byte offset just past the last chunk applied. */
    private offset = 0;

    private checkpoints: Checkpoint[] = [];
    private frames = new Map<number, ReplayFrame>();

    /** Serialises seeks - two concurrent requests would corrupt the cursor. */
    private queue = new SerialQueue();

    /* Set by invalidate() once a compaction has rewritten this file out from
     * under this cursor. this.offset/checkpoints name byte positions in the
     * file as it was before the rewrite, so a caller that already held this
     * session from before the swap - queued behind renderExclusive, or
     * mid-seek - must not be allowed to read the new file at them: either the
     * framing decodes garbage, or it coincidentally lands on a real chunk
     * boundary and silently renders the wrong moment. */
    private invalidated = false;

    /* Set once the file's `Footer` has been read: the season is over and the
     * file will never grow. What lets a frame at or past the end be cached -
     * see `renderExclusive`. */
    private sealed = false;

    private constructor(private readonly filepath: string) {}

    /** Called by invalidateReplaySession - see its own doc comment. */
    public invalidate() {
        this.invalidated = true;
    }

    static open(filename: string) {
        return new ReplaySession(recordingPath(filename));
    }

    /** Earliest and latest moment this recording can render. */
    public get bounds() {
        return { from: this.checkpoints[0]?.at ?? 0, to: this.at };
    }

    /**
     * Renders the canvas as of `target`, as a PNG.
     *
     * Results are cached per timestamp, so a scrubber that returns to a moment
     * it has already shown costs nothing - and a cached frame is served
     * whatever the budget says, since it costs nothing either.
     *
     * `caller` is whose render budget this is charged to: the requesting
     * address (see `CALLER_BUDGET_MS`).
     */
    public async render(target: number, caller?: string): Promise<Buffer> {
        return (await this.renderFrame(target, caller)).png;
    }

    /**
     * `render`, with the corner the frame was drawn from.
     *
     * A past moment's window is its own - an expansion anchored left or up,
     * or any season whose canvas moves, puts the corner somewhere other than
     * where the live one is - and a PNG says how big it is but not where on
     * the plane it starts. A client handed only the image read it against the
     * live corner, so hovering, the coordinate readout and a shared link were
     * all off by however far the canvas had moved since.
     */
    public renderFrame(target: number, caller?: string): Promise<ReplayFrame> {
        if (this.invalidated)
            return Promise.reject(new ReplaySessionInvalidatedError());

        const cached = this.frames.get(target);
        if (cached) return Promise.resolve(cached);

        try {
            assertRenderBudget(caller);
        } catch (err) {
            return Promise.reject(err);
        }

        return this.queue.run(() => this.renderExclusive(target, caller));
    }

    private async renderExclusive(
        target: number,
        caller?: string,
    ): Promise<ReplayFrame> {
        /* Checked again here, not just in render(): this call may have sat
         * behind another one in the queue, and a compaction can have swapped
         * the file out from under it while it waited. */
        if (this.invalidated) throw new ReplaySessionInvalidatedError();

        // Another caller may have rendered it while this one queued.
        const cached = this.frames.get(target);
        if (cached) return cached;

        /* Again, not only in render(): a call can have queued while the
         * budget still had room and reached the front after it ran out. */
        assertRenderBudget(caller);

        const startedAt = Date.now();
        try {
            return await this.draw(target);
        } finally {
            const now = Date.now();
            chargeRender(caller, now, now - startedAt);
        }
    }

    private async draw(target: number): Promise<ReplayFrame> {
        const settled = await this.seek(target);

        /* No canvas at all. The opening keyframe is applied whatever the target
         * (see seek), so reaching here means the recording never had one - an
         * empty file, or one truncated back past it. Answered as a missing
         * frame rather than left to sharp, which raises a 500 on a buffer of
         * zero area. */
        if (!this.width || !this.height)
            throw new EntityNotFoundError("moment");

        const png = await sharp(Buffer.from(this.colors), {
            raw: {
                width: this.width,
                height: this.height,
                channels: 3,
            },
        })
            .png({
                compressionLevel: PNG_COMPRESSION,
                adaptiveFiltering: false,
            })
            .toBuffer();

        /* Cached only once nothing can change it. A frame for a moment inside
         * the not-yet-flushed tail of a running season is the canvas as the
         * file knows it *now* - up to a flush interval short of what a request
         * for the same moment will find once the tail has been written - and a
         * frame held for the life of the session would keep answering with the
         * old one. It is safe once the file goes on past the target (every
         * placement at or before it has been flushed, since flushes are in
         * order) or the recording is sealed. Anything else is simply rendered
         * again, which from a cursor already at the end costs an encode and no
         * replay. */
        const frame: ReplayFrame = { png, minX: this.minX, minY: this.minY };

        if (settled || this.sealed) {
            this.frames.set(target, frame);

            // Oldest-inserted out first; Map preserves insertion order.
            if (this.frames.size > MAX_FRAMES) {
                this.frames.delete(this.frames.keys().next().value!);
            }
        }

        return frame;
    }

    /**
     * Moves the cursor to `target`.
     *
     * Resolves to whether the file carries on past that moment - that a chunk
     * stamped after it was met - which is what makes what was rendered final.
     */
    private async seek(target: number): Promise<boolean> {
        let settled = false;

        /* Backwards means the deltas already applied cannot be undone - the
         * format records what a pixel became, never what it was. Rewind to a
         * checkpoint at or before the target and go forward from there. */
        if (target < this.at) this.restore(target);

        const start = this.offset;

        /* Measured from where the cursor actually is, not from the newest
         * checkpoint on the ladder.
         *
         * Those are the same thing only while seeking forward past everything
         * ever visited. After a backward `restore()` the cursor sits on an early
         * checkpoint while the ladder's last rung is still far ahead, so
         * `event.at - sinceCheckpoint` stayed negative for the whole re-walked
         * span and not one new checkpoint was laid down - the region a scrubber
         * is being dragged through, and therefore the one most likely to be
         * asked for again, was the only region with no rungs in it. Every later
         * seek into it replayed from the same distant checkpoint. */
        let sinceCheckpoint = this.at;

        for await (const { event, offset, size } of this.events(start)) {
            /* A compaction can land mid-stream: the read already in flight was
             * opened against whichever file existed at that moment, and if
             * that was the rewrite, everything decoded from it is keyed by
             * offsets that meant something in the file this cursor last saw.
             * Caught per chunk rather than only at seek()'s entrance, since a
             * seek spanning many chunks would otherwise keep going for as
             * long as the read stays open. */
            if (this.invalidated) throw new ReplaySessionInvalidatedError();

            /* A resize stamped after the target belongs to the future of the
             * moment being rendered - applying it would move the canvas to a
             * state that did not exist yet. Stop, exactly as for a late delta.
             *
             * Unless nothing has established a size yet, in which case this is
             * the recording's opening resize: the one chunk that says how big
             * the canvas is, and the only thing standing between a target and a
             * canvas of no area at all. The scrubber dragged to the very start
             * of the season lands exactly there - a game's startedAt is a
             * moment or two earlier than the first thing written for it - and
             * what came back was not an empty frame but a 500, because sharp
             * cannot encode a 0x0 image. That season opens blank anyway, so
             * honouring a resize a few milliseconds early costs nothing. */
            if (
                event.type === "resize" &&
                event.at !== null &&
                event.at > target &&
                this.width !== 0
            ) {
                settled = true;
                break;
            }

            if (event.type === "resize") {
                const opening = this.width === 0;

                this.reframe(event);
                this.offset = offset + size;

                /* The cursor now holds this window, so it is at least this
                 * late. Only deltas used to move `at`, and a recording ending
                 * on a resize left it at the delta before: a later request
                 * for a moment between the two read as "forward", skipped the
                 * rewind and drew the future window - cached for a day on a
                 * finished season. Not for the opening resize, which is
                 * applied early on purpose (see above). */
                if (!opening && event.at !== null)
                    this.at = Math.max(this.at, event.at);
                continue;
            }

            if (event.type !== "delta") {
                this.offset = offset + size;
                continue;
            }

            /* A delta's timestamp is its flush, so the window it covers can
             * straddle the target: some of its pixels belong to the moment
             * being rendered and some do not. Apply only the ones placed at or
             * before it, using each pixel's own offset. */
            const partial = event.at !== null && event.at > target;

            this.apply(
                partial
                    ? event.changes.filter(
                          (pixel) =>
                              (pixelPlacedAt(event.at, pixel) ?? 0) <= target,
                      )
                    : event.changes,
            );

            /* A partially applied delta must not move the cursor past itself -
             * the rest of its pixels are still in the future and have to be
             * reachable when the target moves on. */
            if (partial) {
                this.at = target;
                settled = true;
                break;
            }

            this.offset = offset + size;

            if (event.at !== null) {
                this.at = event.at;

                if (event.at - sinceCheckpoint >= CHECKPOINT_SPACING_MS) {
                    this.checkpoint();
                    sinceCheckpoint = event.at;
                }
            }
        }

        return settled;
    }

    /** Restores the newest checkpoint at or before `target`. */
    private restore(target: number) {
        let chosen: Checkpoint | undefined;

        for (const checkpoint of this.checkpoints) {
            if (checkpoint.at > target) break;
            chosen = checkpoint;
        }

        if (!chosen) {
            // Nothing early enough - start over from the top of the file, and
            // with it the whole ladder, every rung of which is now ahead of the
            // cursor. See the note at the end of this method.
            this.checkpoints.length = 0;
            this.colors = new Uint8ClampedArray(0);
            this.width = 0;
            this.height = 0;
            this.minX = 0;
            this.minY = 0;
            this.at = 0;
            this.offset = 0;
            return;
        }

        this.width = chosen.width;
        this.height = chosen.height;
        this.minX = chosen.minX;
        this.minY = chosen.minY;
        this.colors = new Uint8ClampedArray(chosen.colors);
        this.at = chosen.at;
        this.offset = chosen.offset;

        /* Everything ahead of the cursor goes, and the ladder stays sorted by
         * `at` - which `restore()`'s own loop above relies on, since it breaks at
         * the first rung past the target.
         *
         * Without this, the forward replay from here (which now lays down rungs
         * again, see `seek`) would push entries with a smaller `at` than ones
         * already at the end of the array, and an unsorted ladder makes that
         * loop stop at the first rung it happens to meet - which is how a
         * perfectly good early checkpoint gets passed over for a full replay
         * from byte 0. What is dropped costs nothing: the cursor is behind
         * these moments, so reaching them means walking through them anyway, and
         * walking is what creates them. */
        const index = this.checkpoints.indexOf(chosen);
        if (index !== -1) this.checkpoints.length = index + 1;
    }

    private checkpoint() {
        this.checkpoints.push({
            at: this.at,
            offset: this.offset,
            width: this.width,
            height: this.height,
            minX: this.minX,
            minY: this.minY,
            colors: new Uint8ClampedArray(this.colors),
        });

        /* Drop every other one rather than the oldest: the point is to stay
         * spread across the season, and evicting from one end would leave the
         * ladder bunched at the other. */
        if (this.checkpoints.length > MAX_CHECKPOINTS) {
            this.checkpoints = this.checkpoints.filter(
                (_, index) =>
                    index % 2 === 0 || index === this.checkpoints.length - 1,
            );
        }
    }

    /**
     * Moves the frame onto a new window, keeping what is still inside it.
     *
     * The mirror of `CanvasService.reframe`, and the reason a Resize chunk can
     * carry no pixels: everything already rendered keeps its coordinate, so
     * only the rectangle it is drawn into moves.
     */
    private reframe(to: {
        width: number;
        height: number;
        minX: number;
        minY: number;
    }) {
        /* The same bounds `readSnapshot` and `CanvasService.reframe` hold a
         * window to. Every number here comes out of the file, and a file the
         * writer could never have produced - a bit flip in a Resize - would
         * otherwise size this allocation however it liked. */
        if (!isValidWindow(to.width, to.height, to.minX, to.minY))
            throw new ReplayRecordingDefectError("impossible_window", to);

        const colors = new Uint8ClampedArray(to.width * to.height * 3).fill(
            255,
        );

        const shiftX = this.minX - to.minX;
        const shiftY = this.minY - to.minY;

        for (let row = 0; row < this.height; row++) {
            const movedRow = row + shiftY;
            if (movedRow < 0 || movedRow >= to.height) continue;

            /* Clipped per axis before the copy: a row hanging off one side is
             * trimmed, not dropped - a cut on one axis only would otherwise
             * lose rows it kept every pixel of. */
            const from = Math.max(0, -shiftX);
            const until = Math.min(this.width, to.width - shiftX);
            if (until <= from) continue;

            const src = (row * this.width + from) * 3;
            const dst = (movedRow * to.width + from + shiftX) * 3;

            colors.set(
                this.colors.subarray(src, src + (until - from) * 3),
                dst,
            );
        }

        this.width = to.width;
        this.height = to.height;
        this.minX = to.minX;
        this.minY = to.minY;
        this.colors = colors;
    }

    private apply(pixels: PixelData[]) {
        for (const pixel of pixels) {
            if (pixel.x == null || pixel.y == null || pixel.color == null)
                continue;

            const column = pixel.x - this.minX;
            const row = pixel.y - this.minY;

            /* Per axis, not against the buffer length: an x past the right
             * edge still lands inside the array, one row down, so a single
             * bounds check would smear it along the left edge rather than
             * drop it. */
            if (column < 0 || row < 0) continue;
            if (column >= this.width || row >= this.height) continue;

            const index = (row * this.width + column) * 3;

            const [r, g, b] = translate.number(pixel.color);

            this.colors[index] = r;
            this.colors[index + 1] = g;
            this.colors[index + 2] = b;
        }
    }

    /* Pairs each event back up with the chunk it came from - the cursor needs
     * the byte position to resume, which readRecordingEvents drops. */
    private async *events(start: number) {
        for await (const { chunk, offset, size } of readRecording(
            this.filepath,
            { start },
        )) {
            // A footer is no event, but it says the file will not grow.
            if (chunk.footer) this.sealed = true;

            for (const event of toRecordingEvents(chunk)) {
                yield { event, offset, size };
            }
        }
    }
}

/**
 * One cursor per recording, kept between requests.
 *
 * A scrubber issues a stream of nearby timestamps, and a cursor that survives
 * makes each of those an incremental step instead of a replay from byte 0.
 * Only a couple are held: each carries checkpoint snapshots of the canvas.
 */
const MAX_SESSIONS = 2;
const sessions = new Map<string, ReplaySession>();

/**
 * The cursor for one recording, opening it if nothing is holding it yet.
 *
 * `caller` is the requesting address, whose render budget has to have room
 * before a cursor is opened on its behalf.
 */
export function getReplaySession(filename: string, caller?: string) {
    let session = sessions.get(filename);

    if (!session) {
        /* Before opening, not only before rendering: opening evicts somebody
         * else's cursor, and a cursor that cannot be used yet should not cost
         * anybody theirs. */
        assertRenderBudget(caller);

        session = ReplaySession.open(filename);
        sessions.set(filename, session);

        // Insertion order, so the least recently opened goes first.
        if (sessions.size > MAX_SESSIONS) {
            sessions.delete(sessions.keys().next().value!);
        }
    }

    return session;
}

/** Drops every cursor. Called when a season starts on top of the old one. */
export function resetReplaySessions() {
    sessions.clear();
}

/**
 * Drops the cursor for one recording, rather than every open one.
 *
 * Called after `RecordingService.compact` rewrites a file out from under a
 * live session: its `offset`/`checkpoints` name byte positions in the file
 * as it was before the rewrite, and its `frames` cache can hold a PNG of the
 * artwork the compaction just erased. There is no way to salvage a cursor
 * across that - the framing is self-delimiting forward-only, so resuming at
 * a stale offset either ends the read early or decodes garbage - so, same as
 * a missed snapshot cache, the fix is to drop it and let the next request
 * pay for a fresh open() instead of trusting a byte position that no longer
 * means what it did.
 *
 * Dropping it from the map only stops a *new* caller from reaching it - a
 * request that already holds this exact session object (queued behind a
 * render, or mid-seek) still has it and would otherwise keep using it. Marked
 * invalidated too, so such a caller fails with a retryable error instead of
 * silently reading the new file at offsets that named a place in the old one.
 */
export function invalidateReplaySession(filename: string) {
    sessions.get(filename)?.invalidate();
    sessions.delete(filename);
}
