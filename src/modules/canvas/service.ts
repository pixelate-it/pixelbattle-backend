import sharp, { type Channels } from "sharp";
import type { FastifyBaseLogger } from "fastify";
import {
    anchorOffset,
    type CanvasAnchor,
    type Pixel,
    type PixelMeta,
    type Point,
} from "./types";
import { translate } from "@utils";
import { config } from "@core/config";
import type { RecordingService } from "./record";

/* zlib level for the served canvas PNG, re-rendered every second and served
 * with max-age=1. On a realistic canvas at the size cap, 9 costs 458ms against
 * 164ms for 6 - 2.8x - and buys 3.5% fewer bytes. Level 9 works hardest on
 * exactly the partly-compressible mix a real canvas is. See BENCHMARKS.md §3. */
const PNG_COMPRESSION = 6;

export class CanvasService {
    private changes: Set<number> = new Set();

    /**
     * Who painted what, for the pixels somebody actually painted.
     *
     * **Sparse: a missing entry is a blank pixel, not an id off the canvas.**
     * Use `contains` for the bounds question - the two used to be the same
     * test, because this Map held an entry per addressable id whether or not
     * anyone had ever touched it, and that seeding was the single most
     * expensive thing the canvas did: 470 ms of the 626 ms `resize`, and the
     * bulk of the ~190 B/px in BENCHMARKS.md §2, spent describing pixels that
     * are white and unattributed and always were.
     *
     * `colors` stays dense, and has to: it is the raw buffer sharp renders and
     * a row of it moves as one memcpy, which is 3 ms of a resize rather than
     * 470. Only authorship is sparse.
     *
     * The invariant that makes the sparseness safe is that **colour and
     * authorship are written together** - `setPixel` and `restore` are the
     * only ways a colour changes - so "no entry" really does mean white,
     * unattributed and never placed. Every reader that walks the canvas
     * (`sparsePixels`, `checksum`, a rollback's targets, the tag census)
     * skipped exactly those pixels already; they now simply never see them.
     */
    public pixels: Map<number, PixelMeta>;
    public colors: Uint8ClampedArray;
    public syncInterval?: Timer;
    public buildInterval?: Timer;
    public cachedImage: Buffer | null = null;
    public recording?: RecordingService;

    /* Assigned by the canvas plugin once Fastify exists. The intervals are
     * armed before that, so it is read at call time, not captured. */
    public logger?: FastifyBaseLogger;

    /**
     * Notified with the ids written by each successful flush.
     *
     * Assigned from outside (the stats plugin) rather than imported, so the
     * canvas keeps knowing nothing about what consumes it. The set handed over
     * is exactly what went into the delta, which is what makes anything
     * counting from it agree with a later replay of that same recording.
     */
    public onFlush?: (ids: ReadonlySet<number>) => void;

    /* Whether anything has changed since the last PNG render. Deliberately not
     * `changes`, which is the recording's pending-delta set and gets emptied
     * by flush() every syncTime - it says nothing about what the last *image*
     * did or did not already contain. */
    private dirty = true;

    /* Tail of the serial task queue - see exclusive(). */
    private tail: Promise<unknown> = Promise.resolve();

    /**
     * Where local (0, 0) sits relative to the season's *canonical* (0, 0) -
     * the coordinate space the canvas had when the season started.
     *
     * A resize grows the canvas around the existing artwork, so unless the
     * anchor is top-left every existing (x, y) shifts. Canonical coordinates
     * are the ones fixed to the content instead of to the buffer, which is
     * what makes a permalink, a saved stencil, or a checksum keep meaning
     * anything across an expansion. See `Keyframe.origin_x` in molten.ore.
     *
     * Accumulates: each resize adds that resize's anchor offset. Grow-only
     * plus `anchorOffset`'s non-negative result means these only ever
     * increase, though a *canonical* coordinate is signed - art painted into
     * space added on the left or top has local < origin.
     */
    public originX = 0;
    public originY = 0;

    private constructor(
        public width: number,
        public height: number,
        public readonly bitPP = 3,
    ) {
        this.colors = new Uint8ClampedArray(0);
        this.pixels = new Map();

        this.blank(width, height);
    }

    static async create(width: number, height: number, bitPP = 3) {
        const service = new CanvasService(width, height, bitPP);
        await service.init();
        service.syncInterval = setInterval(
            () => void service.report(service.sync(), "canvas.sync_failed"),
            config.syncTime,
        );
        return service;
    }

    public async init() {
        await this.buildImage();
        this.buildInterval = setInterval(
            () => void this.report(this.buildImage(), "canvas.build_failed"),
            1000,
        );
    }

    /**
     * Swallows and logs a rejection from an interval callback. Without this an
     * ENOSPC from the recording, or a sharp failure, surfaces as an unhandled
     * rejection - which Bun treats as fatal.
     */
    private async report(task: Promise<unknown>, event: string) {
        try {
            await task;
        } catch (err) {
            if (this.logger) this.logger.error({ err }, event);
            else console.error(event, err);
        }
    }

    /**
     * Runs `task` with exclusive access to the pixel buffers, serialised
     * against every other exclusive task.
     *
     * `sync()` reads colors *after* awaiting the recording write, so a resize
     * landing mid-flush would make it encode old pixel ids against the new
     * width. Everything that mutates or snapshots the whole canvas goes
     * through here so that cannot interleave.
     */
    public exclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.tail.then(task, task);

        // Keep the chain alive regardless of how this task settled.
        this.tail = run.catch(() => {});

        return run;
    }

    /* Allocates a fresh all-white canvas of the given size. Synchronous on
     * purpose: callers rely on there being no await between the old buffers
     * going away and the new ones being in place. */
    private blank(width: number, height: number) {
        const size = width * height;

        this.width = width;
        this.height = height;
        this.colors = new Uint8ClampedArray(size * this.bitPP).fill(255);
        /* Empty, not seeded. See the note on `pixels`: a blank pixel is one
         * with no entry, and a fresh canvas is entirely blank. */
        this.pixels = new Map();

        // Replaces the buffer wholesale, so setColor never sees it.
        this.dirty = true;
    }

    /**
     * Wipes the canvas back to blank at a new size, for a fresh game.
     *
     * A new season is a new canonical space, so the origin goes back to zero -
     * a replay that reaches a *resize* keyframe restores the recorded one
     * afterwards with `setOrigin`.
     */
    public reset(width: number, height: number) {
        this.blank(width, height);
        this.changes.clear();

        this.originX = 0;
        this.originY = 0;
    }

    /**
     * Restores the origin a recording carried, since replaying a resize
     * keyframe goes through `reset()` and cannot re-derive it - the anchor is
     * not on disk, only its result.
     */
    public setOrigin(x: number, y: number) {
        this.originX = x;
        this.originY = y;
    }

    /** Local canvas coordinates for a canonical point. */
    public toLocal({ x, y }: Point): Point {
        return { x: x + this.originX, y: y + this.originY };
    }

    /** Canonical (resize-stable) coordinates for a local point. May be negative. */
    public toCanonical({ x, y }: Point): Point {
        return { x: x - this.originX, y: y - this.originY };
    }

    /**
     * Digest of everything painted on the canvas, in canonical coordinates.
     *
     * Written into a recording's `Footer` so a second implementation - molten
     * in Go, an MLT bridge in C - can prove it decoded the file to the same
     * canvas the writer had, rather than to something that merely renders
     * without erroring.
     *
     * The digest is xxHash64 (seed 0) over the non-blank pixels sorted by
     * canonical (y, x), each a 12-byte little-endian record of int32 x, int32
     * y, uint32 color. Sorted because `pixels` is a Map and iteration order is
     * insertion order, which a resize and a replay do not agree on; canonical
     * because a raw id is `y * width + x` and would otherwise change under
     * every pixel on the canvas the moment it grows.
     *
     * "Blank" matches `sparsePixels`: white, unattributed, and never placed.
     * That keeps the digest over exactly the pixels a keyframe writes, so a
     * reader that rebuilt the canvas from one can reproduce it.
     */
    public checksum(): bigint {
        const RECORD = 12;

        const painted: number[] = [];

        for (const [id, pixel] of this.pixels) {
            if (
                pixel.author === null &&
                pixel.tag === null &&
                this.getColor(id) === 0xffffff
            )
                continue;

            painted.push(id);
        }

        /* Ids are y-major against one width, so ordering by id already orders
         * by (y, x) - and subtracting a constant origin from both axes cannot
         * reorder them. Sorting the ids is the same order as sorting the
         * canonical pairs, for a fraction of the allocation. */
        painted.sort((a, b) => a - b);

        const buffer = Buffer.allocUnsafe(painted.length * RECORD);

        for (const [index, id] of painted.entries()) {
            const { x, y } = this.toCanonical(this.startPointXY(id));
            const at = index * RECORD;

            buffer.writeInt32LE(x, at);
            buffer.writeInt32LE(y, at + 4);
            buffer.writeUInt32LE(this.getColor(id), at + 8);
        }

        return Bun.hash.xxHash64(buffer);
    }

    /**
     * Grows the canvas, keeping existing artwork intact at `anchor`.
     *
     * Grow-only, and deliberately still so: shrinking destroys recorded pixels,
     * and nothing should be able to do that by passing a smaller number to the
     * routine everything already calls. `contract()` is the way to lose
     * artwork, and it is named for it.
     *
     * Fully synchronous so it is atomic against `setPixel` on Bun's single JS
     * thread - callers must still wrap it in `exclusive()` together with the
     * surrounding flush/record.
     *
     * Returns where the old top-left corner ended up.
     */
    public resize(width: number, height: number, anchor: CanvasAnchor): Point {
        if (width < this.width || height < this.height) {
            throw new RangeError(
                `canvas can only grow: ${this.width}x${this.height} -> ${width}x${height}`,
            );
        }

        const offset = anchorOffset(anchor, this, { width, height });

        if (width === this.width && height === this.height) return offset;

        const { bitPP } = this;
        const oldWidth = this.width;
        const oldHeight = this.height;
        const oldColors = this.colors;
        const oldPixels = this.pixels;
        const oldChanges = this.changes;

        const colors = new Uint8ClampedArray(width * height * bitPP).fill(255);
        /* Only what was painted is carried over - the loop below skipped blank
         * metas even when they were all pre-created, so seeding the new map
         * was building 1.5M objects to overwrite a few thousand of them and
         * throw the rest away. */
        const pixels = new Map<number, PixelMeta>();

        const remap = (id: number) => {
            const x = id % oldWidth;
            const y = Math.floor(id / oldWidth);

            return (y + offset.y) * width + (x + offset.x);
        };

        for (let y = 0; y < oldHeight; y++) {
            const srcRow = y * oldWidth;
            const dstRow = (y + offset.y) * width + offset.x;

            // Whole row of colors moves as one contiguous copy.
            colors.set(
                oldColors.subarray(srcRow * bitPP, (srcRow + oldWidth) * bitPP),
                dstRow * bitPP,
            );

            for (let x = 0; x < oldWidth; x++) {
                const meta = oldPixels.get(srcRow + x);
                if (
                    !meta ||
                    (meta.author === null &&
                        meta.tag === null &&
                        meta.placedAt === null)
                )
                    continue;

                const id = dstRow + x;

                /* The old map is dropped whole at the end of this method, so
                 * its entries are ours to re-address rather than copy: on a
                 * fully painted canvas at the cap that is a million objects
                 * not allocated, which is most of what a resize still costs.
                 *
                 * Carrying placedAt across is what makes an in-process
                 * expansion lossless - the resize keyframe it writes cannot
                 * express these times, so only a later replay of that file
                 * loses them. */
                meta.id = id;
                pixels.set(id, meta);
            }
        }

        /* Pending ids were addressed against the old width. Callers flush
         * before resizing, so this is normally empty - remap it anyway rather
         * than silently recording pixels at the wrong coordinates. */
        const changes = new Set<number>();
        for (const id of oldChanges) changes.add(remap(id));

        this.width = width;
        this.height = height;
        this.colors = colors;
        this.pixels = pixels;
        this.changes = changes;

        /* Every existing pixel just moved by `offset`, so local (0, 0) is now
         * that much further from where the season started. Cumulative: a
         * second expansion stacks on the first. */
        this.originX += offset.x;
        this.originY += offset.y;

        // Same as blank(): the buffer is swapped, not written through.
        this.dirty = true;

        return offset;
    }

    /**
     * Shrinks the canvas, keeping the part of it `anchor` points at and
     * **destroying everything outside**.
     *
     * The mirror of `resize`, and separate from it on purpose: losing artwork
     * has to be something a caller asked for by name. Synchronous for the same
     * reason, and with the same requirement that the caller holds
     * `exclusive()` around the flush and the keyframe.
     *
     * Returns where the old top-left corner ended up - **negative**, since the
     * surviving area starts inside the old one - so a caller can treat the two
     * directions alike, and how many painted pixels were destroyed, which only
     * this direction has to answer for.
     */
    public contract(
        width: number,
        height: number,
        anchor: CanvasAnchor,
    ): { offset: Point; destroyed: number } {
        if (width > this.width || height > this.height) {
            throw new RangeError(
                `contract only shrinks: ${this.width}x${this.height} -> ${width}x${height}`,
            );
        }

        if (width < 1 || height < 1) {
            throw new RangeError(`canvas cannot vanish: ${width}x${height}`);
        }

        /* The arguments are swapped against `resize`'s call: growing asks
         * "where does the old canvas sit inside the new one", shrinking asks
         * "where does the new canvas sit inside the old one". Same anchor
         * maths, same tested function, opposite direction. */
        const cut = anchorOffset(anchor, { width, height }, this);

        const offset = { x: -cut.x, y: -cut.y };

        if (width === this.width && height === this.height)
            return { offset, destroyed: 0 };

        /**
         * A canonical coordinate is `local - origin`, and both `Canvas.origin_x`
         * on the wire and molten's `Keyframe.origin_x` are **uint32**. So a
         * canvas that cut into the space its season started in has an origin it
         * cannot express, and every permalink and stencil built against it
         * would be wrong by the difference.
         *
         * Refused here rather than clamped, because clamping would silently
         * move the canonical space instead. The caller's floor - for a mode,
         * the season's starting size - is what keeps this unreachable.
         */
        if (this.originX - cut.x < 0 || this.originY - cut.y < 0) {
            throw new RangeError(
                `contract would put the origin before the season's own: ` +
                    `${this.originX},${this.originY} - ${cut.x},${cut.y}`,
            );
        }

        const { bitPP } = this;
        const oldWidth = this.width;
        const oldPixels = this.pixels;
        const oldChanges = this.changes;

        const colors = new Uint8ClampedArray(width * height * bitPP).fill(255);
        const pixels = new Map<number, PixelMeta>();

        /* Undefined for anything being cut away, which is what makes the two
         * loops below able to say "did this survive" without repeating the
         * bounds arithmetic. */
        const remap = (id: number): number | undefined => {
            const x = (id % oldWidth) - cut.x;
            const y = Math.floor(id / oldWidth) - cut.y;

            if (x < 0 || y < 0 || x >= width || y >= height) return undefined;

            return y * width + x;
        };

        for (let y = 0; y < height; y++) {
            const srcRow = (y + cut.y) * oldWidth + cut.x;

            // Whole surviving row of colors moves as one contiguous copy.
            colors.set(
                this.colors.subarray(srcRow * bitPP, (srcRow + width) * bitPP),
                y * width * bitPP,
            );
        }

        /* Walks what is painted rather than the surviving area: the map is
         * sparse, so this is O(painted) either way round, and iterating it is
         * also the only way to count what is being destroyed. */
        let destroyed = 0;

        for (const [id, meta] of oldPixels) {
            const moved = remap(id);

            if (moved === undefined) {
                destroyed++;
                continue;
            }

            // Re-addressed in place; the old map is dropped whole below.
            meta.id = moved;
            pixels.set(moved, meta);
        }

        const changes = new Set<number>();
        for (const id of oldChanges) {
            const moved = remap(id);
            /* A pending id that did not survive is dropped rather than
             * remapped: there is no pixel for it to describe any more, and
             * `writeDelta` would encode whatever now lives at that address. */
            if (moved !== undefined) changes.add(moved);
        }

        this.width = width;
        this.height = height;
        this.colors = colors;
        this.pixels = pixels;
        this.changes = changes;

        // Mirror of resize: the surviving art moved towards the origin.
        this.originX -= cut.x;
        this.originY -= cut.y;

        this.dirty = true;

        return { offset, destroyed };
    }

    /**
     * Re-renders the cached PNG, if the canvas has actually moved since the
     * last one. Between seasons nothing may be placed, so without this guard
     * the server re-encodes a byte-identical image once a second forever.
     */
    public async buildImage() {
        if (!this.dirty) return;

        /* Cleared before the await, not after: a pixel placed while sharp is
         * working has to leave the canvas dirty for the next tick rather than
         * be swallowed by the render that was already in flight. */
        this.dirty = false;

        try {
            await this.render();
        } catch (err) {
            this.dirty = true;
            throw err;
        }
    }

    private async render() {
        this.cachedImage = await sharp(this.colors, {
            raw: {
                width: this.width,
                height: this.height,
                channels: this.bitPP as Channels,
            },
        })
            .withExif({
                IFD0: {
                    Copyright: "Pixelate It!",
                    Software:
                        "https://github.com/pixelate-it/pixelbattle-backend",
                },
            })
            .toFormat("png", {
                compressionLevel: PNG_COMPRESSION,
                adaptiveFiltering: false,
            })
            .toBuffer();
    }

    public async buildRegion(
        startX: number,
        startY: number,
        endX: number,
        endY: number,
    ): Promise<Buffer> {
        const regionWidth = endX - startX;
        const regionHeight = endY - startY;

        const regionColors = new Uint8ClampedArray(
            regionWidth * regionHeight * this.bitPP,
        );
        for (let y = 0; y < regionHeight; y++) {
            const srcOffset = ((startY + y) * this.width + startX) * this.bitPP;
            const dstOffset = y * regionWidth * this.bitPP;
            regionColors.set(
                this.colors.subarray(
                    srcOffset,
                    srcOffset + regionWidth * this.bitPP,
                ),
                dstOffset,
            );
        }

        return (
            sharp(regionColors, {
                raw: {
                    width: regionWidth,
                    height: regionHeight,
                    channels: this.bitPP as Channels,
                },
            })
                /* Deliberately not PNG_COMPRESSION: an avatar is a few hundred
                 * pixels, encoded once, then served immutable for a year. Paying
                 * the slowest level once is free here, unlike the canvas. */
                .toFormat("png", { compressionLevel: 9 })
                .toBuffer()
        );
    }

    /** Periodic flush. Takes the lock; do not call from inside exclusive(). */
    public async sync() {
        if (!this.changes.size) return;

        await this.exclusive(() => this.flush());
    }

    /**
     * Writes pending changes to the recording. Unlocked - the caller must
     * already hold exclusive(), which is how a resize can flush the old
     * coordinates before remapping without deadlocking on itself.
     */
    public async flush() {
        if (!this.changes.size) return;

        const snapshot = new Set(this.changes);
        this.changes.clear();

        try {
            await this.recording?.writeDelta(snapshot);

            // Only after the write succeeds - a failed flush is retried, and
            // counting its ids twice would inflate whatever is listening.
            this.onFlush?.(snapshot);
        } catch (err) {
            /* Cleared up front so placements made during the write are not
             * swallowed by it - but a failed write must not take the batch
             * with it, so put the ids back and let the next tick retry. Ids
             * are positions, so re-adding one that has since been repainted
             * just records the newer color. */
            for (const id of snapshot) this.changes.add(id);

            throw err;
        }
    }

    /**
     * @param at when the placement happened, defaulting to now. Only a replay
     * passes this - it lets a recovered delta stamp its historical time without
     * a second write path.
     */
    public setPixel(pixel: Pixel, at: number | null = Date.now()) {
        const { color, ...data } = pixel;

        this.setColor(data.id, color);
        this.pixels.set(pixel.id, { ...data, placedAt: at });
        this.changes.add(pixel.id);
    }

    public fillRegion(
        startX: number,
        startY: number,
        endX: number,
        endY: number,
        color: number,
        author: bigint | null,
        tag: bigint | null,
    ) {
        // Hoisted: the whole region lands at one instant, not one per pixel.
        const at = Date.now();

        for (let y = startY; y < endY; y++) {
            for (let x = startX; x < endX; x++) {
                this.setPixel(
                    {
                        id: this.startPoint({ x, y }),
                        color,
                        author,
                        tag,
                    },
                    at,
                );
            }
        }
    }

    /**
     * What is stored for this pixel, or nothing if it is blank.
     *
     * Absent is **not** out of bounds - see `pixels`. Anything asking "is
     * there such a pixel" wants `contains`; anything asking "who painted it"
     * wants this and should read absent as nobody.
     */
    public getPixel(point: number) {
        return this.pixels.get(point);
    }

    /** Whether an id addresses a pixel on the canvas at its current size. */
    public contains(id: number) {
        return Number.isInteger(id) && id >= 0 && id < this.width * this.height;
    }

    /**
     * Writes a pixel that is being restored rather than placed.
     *
     * Same write as `setPixel` minus the change-tracking: a replay is putting
     * back what a recording already holds, and marking those ids dirty would
     * have the next flush write the whole file's history out again as a fresh
     * delta.
     *
     * Callers bounds-check first. This exists because the replay used to reach
     * straight into the stored `PixelMeta` and mutate it - which worked only
     * so long as every id had one, and would silently restore nothing at all
     * the moment they did not.
     */
    public restore(pixel: Pixel, at: number | null) {
        const { color, ...data } = pixel;

        this.setColor(data.id, color);
        this.pixels.set(pixel.id, { ...data, placedAt: at });
    }

    public setColor(point: number, color: number) {
        const index = this.startIndex(point);
        const [R, G, B] = translate.number(color);

        this.colors[index] = R;
        this.colors[index + 1] = G;
        this.colors[index + 2] = B;

        /* The one choke point every color change goes through - setPixel and
         * fillRegion call it, and so does the recording replay. */
        this.dirty = true;
    }

    public getColor(point: number) {
        const index = this.startIndex(point);

        /* Read the channels directly instead of slicing: keyframes scan every
         * pixel on the canvas, and a copy per pixel is a lot of garbage. */
        return (
            (this.colors[index]! << 16) |
            (this.colors[index + 1]! << 8) |
            this.colors[index + 2]!
        );
    }

    public startPoint({ x, y }: Point) {
        return x + y * this.width;
    }

    public startPointXY(point: number) {
        return {
            x: point % this.width,
            y: Math.floor(point / this.width),
        } as Point;
    }

    private startIndex(point: number) {
        return point * this.bitPP;
    }
}
