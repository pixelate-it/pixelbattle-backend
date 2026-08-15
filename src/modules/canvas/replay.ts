import sharp from "sharp";
import type { PixelData } from "@proto";
import {
    pixelPlacedAt,
    readRecording,
    recordingPath,
    toRecordingEvents,
} from "./reader";
import { translate } from "@utils";
import { EntityNotFoundError } from "@core/errors/api";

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
    private frames = new Map<number, Buffer>();

    /** Serialises seeks - two concurrent requests would corrupt the cursor. */
    private tail: Promise<unknown> = Promise.resolve();

    private constructor(private readonly filepath: string) {}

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
     * it has already shown costs nothing.
     */
    public render(target: number): Promise<Buffer> {
        const cached = this.frames.get(target);
        if (cached) return Promise.resolve(cached);

        const run = this.tail.then(
            () => this.renderExclusive(target),
            () => this.renderExclusive(target),
        );

        this.tail = run.catch(() => {});

        return run;
    }

    private async renderExclusive(target: number): Promise<Buffer> {
        // Another caller may have rendered it while this one queued.
        const cached = this.frames.get(target);
        if (cached) return cached;

        await this.seek(target);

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

        this.frames.set(target, png);

        // Oldest-inserted out first; Map preserves insertion order.
        if (this.frames.size > MAX_FRAMES) {
            this.frames.delete(this.frames.keys().next().value!);
        }

        return png;
    }

    private async seek(target: number) {
        /* Backwards means the deltas already applied cannot be undone - the
         * format records what a pixel became, never what it was. Rewind to a
         * checkpoint at or before the target and go forward from there. */
        if (target < this.at) this.restore(target);

        const start = this.offset;
        let sinceCheckpoint = this.checkpoints.at(-1)?.at ?? -Infinity;

        for await (const { event, offset, size } of this.events(start)) {
            /* A keyframe stamped after the target belongs to the future of the
             * moment being rendered - applying it would resize the canvas (or
             * repaint it) to a state that did not exist yet. Stop, exactly as
             * for a late delta.
             *
             * Unless nothing has established a size yet, in which case this is
             * the recording's opening keyframe: the one chunk that says how big
             * the canvas is, and the only thing standing between a target and a
             * canvas of no area at all. The scrubber dragged to the very start
             * of the season lands exactly there - a game's startedAt is a
             * moment or two earlier than the first thing written for it - and
             * what came back was not an empty frame but a 500, because sharp
             * cannot encode a 0x0 image. That season opens blank anyway, so
             * honouring a keyframe a few milliseconds early costs nothing. */
            if (
                (event.type === "resize" || event.type === "keyframe") &&
                event.at !== null &&
                event.at > target &&
                this.width !== 0
            ) {
                break;
            }

            if (event.type === "resize") {
                this.reframe(event);
                this.offset = offset + size;
                continue;
            }

            if (event.type === "keyframe") {
                this.apply(event.pixels);
                this.offset = offset + size;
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
    }

    /** Restores the newest checkpoint at or before `target`. */
    private restore(target: number) {
        let chosen: Checkpoint | undefined;

        for (const checkpoint of this.checkpoints) {
            if (checkpoint.at > target) break;
            chosen = checkpoint;
        }

        if (!chosen) {
            // Nothing early enough - start over from the top of the file.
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
            for (const event of toRecordingEvents(chunk)) {
                yield { event, offset, size };
            }
        }
    }
}
