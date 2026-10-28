import sharp, { type Channels } from "sharp";
import type { FastifyBaseLogger } from "fastify";
import {
    anchorOffset,
    type CanvasAnchor,
    type Pixel,
    type PixelMeta,
    type Point,
} from "./types";
import { isValidWindow, pack, unpackX, unpackY } from "./coordinates";
import { SerialQueue, translate } from "@utils";
import { config } from "@core/config";
import type { RecordingService } from "./record";

/* zlib level for the served canvas PNG, re-rendered every second and served
 * with max-age=1. On a realistic canvas at the size cap, 9 costs 458ms against
 * 164ms for 6 - 2.8x - and buys 3.5% fewer bytes. Level 9 works hardest on
 * exactly the partly-compressible mix a real canvas is. See BENCHMARKS.md §3. */
const PNG_COMPRESSION = 6;

export class CanvasService {
    private changes: Set<number> = new Set();

    /* Sets `watchWrites()` has handed out, each collecting the coordinate of
     * every `setPixel` while it is registered. Almost always empty, so the
     * loop on the hot path costs nothing worth naming. */
    private writeWatchers = new Set<Set<number>>();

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

    /**
     * Notified of every single pixel's change, with what was there before.
     *
     * `setPixel` and `restore` call it, and so does a `reframe` for each pixel
     * a cut drops. The wholesale swaps - `blank`, `restoreSnapshot` - do not:
     * they replace the whole canvas, and whoever consumes this has to be told
     * of that by the same caller that did it (a season start, a failed one).
     *
     * Assigned from outside, like `onFlush`. The territories count from it;
     * an unflushed write has to reach them, and so does a cut, which a flush
     * never reports at all.
     *
     * `placed` is true only from `setPixel`: a restore puts back what a
     * player painted earlier and is nobody's move now, which matters to
     * anything judging what a player did last.
     */
    public onWrite?: (
        key: number,
        prev: PixelMeta | undefined,
        next: PixelMeta | undefined,
        placed: boolean,
    ) => void;

    /* Whether anything has changed since the last PNG render. Deliberately not
     * `changes`, which is the recording's pending-delta set and gets emptied
     * by flush() every syncTime - it says nothing about what the last *image*
     * did or did not already contain. */
    private dirty = true;

    /* Backs exclusive() - see SerialQueue. */
    private queue = new SerialQueue();

    /**
     * The canvas' top-left corner, in the coordinates every pixel is named by.
     *
     * A coordinate is fixed to the artwork; the buffer is not. Expanding
     * leftwards or upwards puts new addressable space *before* where the
     * season started, so these go negative - which is the whole reason a
     * coordinate is signed.
     *
     * Together with `width`/`height` this says which part of the plane the
     * canvas currently covers. That is what `contains` answers with, what
     * `offsetOf` turns a coordinate into a buffer index with, and the only
     * thing a reader needs to place a keyframe's pixels - which is why it goes
     * onto a resize keyframe and out on `GameState`.
     */
    public minX = 0;
    public minY = 0;

    private constructor(
        public width: number,
        public height: number,
        min: Point = { x: 0, y: 0 },
        public readonly bitPP = 3,
    ) {
        this.colors = new Uint8ClampedArray(0);
        this.pixels = new Map();

        this.blank(width, height);

        /* After blank(), whose own window check only ever sees a corner of
         * (0, 0) - this is the one that validates where the canvas is actually
         * being put. Same order as reset(), for the same reason. */
        this.assertWindow(width, height, min.x, min.y);

        this.minX = min.x;
        this.minY = min.y;
    }

    /**
     * @param min where the canvas' top-left corner sits. Not optional in
     * practice: a boot whose recording is missing or refused never replays a
     * `Resize`, so this is the only thing that can tell the canvas it is not at
     * the origin. Defaulting it silently is how a season that had expanded left
     * came back at (0, 0) and had `GameService.attach()` - which reconciles the
     * corner to the canvas unconditionally - write that wrong corner over the
     * database's right one, permanently.
     */
    static async create(
        width: number,
        height: number,
        min: Point = { x: 0, y: 0 },
        bitPP = 3,
    ) {
        const service = new CanvasService(width, height, min, bitPP);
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
     * Disarms both intervals `create()` and `init()` armed.
     *
     * Neither is unref'd, so without this `app.close()` resolved into a
     * process the event loop still held open - and a sync tick firing after
     * the recording was closed would hand its changes to a null file handle,
     * which drops them rather than throwing. Called by the canvas plugin's
     * `onClose` before its own final sync.
     */
    public destroy() {
        clearInterval(this.syncInterval);
        clearInterval(this.buildInterval);
        this.syncInterval = undefined;
        this.buildInterval = undefined;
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
        return this.queue.run(task);
    }

    /**
     * Guards a size and a corner together against everything the coordinate
     * scheme can fail at: an allocation with no ceiling of its own
     * (`MAX_CANVAS_AREA`), and a corner that would put some pixel in this
     * window outside what `pack` can round-trip (`COORDINATE_LIMIT`).
     *
     * Both numbers can arrive from disk unchecked - a resize chunk replayed
     * from a `.mltn`, a snapshot's own window - so this is what turns a
     * corrupted one into an immediate, cheap refusal instead of an unbounded
     * allocation right here, or a `pack` throw on whichever placement or
     * replayed pixel reaches the corner later, far from where the bad window
     * was actually accepted.
     */
    private assertWindow(
        width: number,
        height: number,
        minX: number,
        minY: number,
    ) {
        if (!isValidWindow(width, height, minX, minY))
            throw new RangeError(
                `canvas window out of bounds: ${width}x${height} @ ${minX},${minY}`,
            );
    }

    /* Allocates a fresh all-white canvas of the given size. Synchronous on
     * purpose: callers rely on there being no await between the old buffers
     * going away and the new ones being in place. */
    private blank(width: number, height: number) {
        // Anchored at the origin - blank() never sets a corner itself, but a
        // width/height that already cannot sit anywhere validly is refused
        // here rather than left for reset()'s own check to catch.
        this.assertWindow(width, height, 0, 0);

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
     * A new season starts its own coordinate space, so the corner goes back to
     * the origin unless a caller says otherwise. Replaying a *resize* keyframe
     * is the one that says otherwise: it comes through here to get the blank
     * canvas the format promises, and the corner is on the keyframe because
     * nothing else on disk could imply it.
     */
    public reset(width: number, height: number, min: Point = { x: 0, y: 0 }) {
        // blank()'s own check only ever sees a corner of (0, 0); this is the
        // one that actually validates where reset() is about to put it.
        this.assertWindow(width, height, min.x, min.y);

        this.blank(width, height);
        this.changes.clear();

        this.minX = min.x;
        this.minY = min.y;
    }

    /**
     * Puts back a whole canvas a caller captured before an operation it could
     * not complete - `GameService.start()`'s own snapshot, taken so a failed
     * roll doesn't strand the season it just blanked with nothing to show for
     * it. Swaps the buffers wholesale, the same as `blank()`. Not `restore()`:
     * that name is already a single pixel's, restored from a recording.
     */
    public restoreSnapshot(snapshot: {
        width: number;
        height: number;
        minX: number;
        minY: number;
        colors: Uint8ClampedArray;
        pixels: Map<number, PixelMeta>;
    }) {
        this.width = snapshot.width;
        this.height = snapshot.height;
        this.colors = snapshot.colors;
        this.pixels = snapshot.pixels;
        this.minX = snapshot.minX;
        this.minY = snapshot.minY;
        this.changes.clear();
        this.dirty = true;
    }

    /**
     * Digest of everything painted on the canvas.
     *
     * Written into a recording's `Footer` so a second implementation - molten
     * in Go, an MLT bridge in C - can prove it decoded the file to the same
     * canvas the writer had, rather than to something that merely renders
     * without erroring.
     *
     * The digest is xxHash64 (seed 0) over the non-blank pixels sorted by
     * (y, x), each a 12-byte little-endian record of int32 x, int32 y, uint32
     * color. Sorted because `pixels` is a Map and iteration order is insertion
     * order, which a resize and a replay do not agree on - the coordinates
     * themselves need no such qualification, which is the point of them.
     *
     * "Blank" matches `sparsePixels`: white, unattributed, and never placed.
     * That keeps the digest over exactly the pixels a keyframe writes, so a
     * reader that rebuilt the canvas from one can reproduce it.
     */
    public checksum(): bigint {
        const RECORD = 12;

        const painted: number[] = [];

        for (const [key, pixel] of this.pixels) {
            if (
                pixel.author === null &&
                pixel.tag === null &&
                this.getColor(pixel.x, pixel.y) === 0xffffff
            )
                continue;

            painted.push(key);
        }

        /* A packed key is y-major, so ordering by key already orders by
         * (y, x) - which is what the digest is defined over. */
        painted.sort((a, b) => a - b);

        const buffer = Buffer.allocUnsafe(painted.length * RECORD);

        for (const [index, key] of painted.entries()) {
            const x = unpackX(key);
            const y = unpackY(key);
            const at = index * RECORD;

            buffer.writeInt32LE(x, at);
            buffer.writeInt32LE(y, at + 4);
            buffer.writeUInt32LE(this.getColor(x, y), at + 8);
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

        /* The artwork does not move - the buffer grows around it - so the
         * corner moves out by exactly the space added before it. Cumulative:
         * a second expansion stacks on the first. */
        this.reframe(width, height, this.minX - offset.x, this.minY - offset.y);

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

        /* A cut can take the corner past where the season started, and nothing
         * stops it: the corner is a signed coordinate, so there is no value it
         * cannot express and no scheme it can put out of step. */
        const destroyed = this.reframe(
            width,
            height,
            this.minX + cut.x,
            this.minY + cut.y,
        );

        return { offset, destroyed };
    }

    /**
     * Moves the canvas onto a new window - a size *and* a corner - keeping
     * every pixel that is still inside it.
     *
     * The one primitive underneath both directions, and the one a replayed
     * `Resize` chunk applies directly. `resize` and `contract` differ only in
     * working the window out from an anchor, which is a choice an admin makes
     * in a live game and no business of a recording: the file records where
     * the canvas ended up, never how it was asked for.
     *
     * Returns how many painted pixels fell outside and were dropped.
     */
    public reframe(
        width: number,
        height: number,
        minX: number,
        minY: number,
    ): number {
        /* Every live caller (resize/contract) already validates its size and
         * corner against this same cap before it ever reaches here - see
         * POST /game and POST /game/expand. What this guard is actually for
         * is the other caller: a `Resize` chunk replayed from a `.mltn` or
         * `.mltn.recover` file on boot or on a history-replay request. That
         * chunk's width/height/corner are plain ints with no ceiling of their
         * own, so a corrupted file or a mismatched backup/snapshot restore
         * would otherwise reach `new Uint8ClampedArray(width * height * ...)`
         * unchecked, or move the corner out far enough that a coordinate
         * still `contains()`-ed by the window is one `pack` cannot round-trip
         * - an unbounded allocation or an uncaught throw on whichever pixel
         * reaches that corner, instead of a clear, immediate, cheap refusal
         * right here. */
        this.assertWindow(width, height, minX, minY);

        if (
            width === this.width &&
            height === this.height &&
            minX === this.minX &&
            minY === this.minY
        )
            return 0;

        const { bitPP } = this;

        /* Where the old buffer's rows land in the new one. Positive when the
         * canvas grew away from the artwork, negative when it was cut into. */
        const shiftX = this.minX - minX;
        const shiftY = this.minY - minY;

        const colors = new Uint8ClampedArray(width * height * bitPP).fill(255);

        for (let row = 0; row < this.height; row++) {
            const movedRow = row + shiftY;
            if (movedRow < 0 || movedRow >= height) continue;

            /* Clipped per axis before the copy: a row that hangs off the left
             * or the right has to be trimmed rather than dropped, or a cut on
             * one axis only would lose rows it kept every pixel of. */
            const from = Math.max(0, -shiftX);
            const to = Math.min(this.width, width - shiftX);
            if (to <= from) continue;

            const srcRow = row * this.width + from;
            const dstRow = movedRow * width + from + shiftX;

            // The surviving span of the row moves as one contiguous copy.
            colors.set(
                this.colors.subarray(
                    srcRow * bitPP,
                    (srcRow + (to - from)) * bitPP,
                ),
                dstRow * bitPP,
            );
        }

        const inside = (x: number, y: number) =>
            x >= minX && y >= minY && x < minX + width && y < minY + height;

        /* Neither map is re-addressed, and that is the point of keying them by
         * coordinate: a reframe moves every buffer offset and no coordinate at
         * all. A *cut* still loses pixels, so they are filtered - by where
         * they are, never by what they are called. */
        let destroyed = 0;
        const pixels = new Map<number, PixelMeta>();

        for (const [key, meta] of this.pixels) {
            if (!inside(meta.x, meta.y)) {
                destroyed++;
                this.emitWrite(key, meta, undefined, false);
                continue;
            }
            pixels.set(key, meta);
        }

        const changes = new Set<number>();
        for (const key of this.changes)
            if (inside(unpackX(key), unpackY(key))) changes.add(key);

        this.width = width;
        this.height = height;
        this.colors = colors;
        this.pixels = pixels;
        this.changes = changes;
        this.minX = minX;
        this.minY = minY;

        // Same as blank(): the buffer is swapped, not written through.
        this.dirty = true;

        return destroyed;
    }

    /**
     * Re-renders the cached PNG, if the canvas has actually moved since the
     * last one. Between seasons nothing may be placed, so without this guard
     * the server re-encodes a byte-identical image once a second forever.
     */
    public async buildImage({ fresh = false }: { fresh?: boolean } = {}) {
        /* One render at a time. `sharp`'s encode is hundreds of milliseconds on
         * a large canvas and this runs on a 1s interval, so two could overlap -
         * two full-canvas PNG encodes competing for CPU, and `cachedImage`
         * assigned by whichever finished last rather than whichever started
         * last. The `dirty` flag already handles catching up: whatever the
         * in-flight render does not cover leaves the canvas dirty for the next
         * tick.
         *
         * That is enough for the tick and not for a caller that is about to
         * tell every client the canvas changed (`fresh`): a resize or a season
         * start landing mid-render used to return at once, the broadcast went
         * out, and every client refetched the in-flight render's image - the
         * old size, read from the old buffer - and then dropped every live
         * pixel as not matching the window it had just been told about. Such a
         * caller waits the outstanding render out and renders again. */
        while (this.rendering) {
            if (!fresh) return;
            await this.rendering.catch(() => {});
        }

        if (!this.dirty) return;

        /* Cleared before the await, not after: a pixel placed while sharp is
         * working has to leave the canvas dirty for the next tick rather than
         * be swallowed by the render that was already in flight. */
        this.dirty = false;
        const startedAt = Date.now();
        this.rendering = this.render();

        try {
            await this.rendering;
            this.cachedImageAt = startedAt;
        } catch (err) {
            this.dirty = true;
            throw err;
        } finally {
            this.rendering = null;
        }
    }

    /* The render outstanding, if any - see buildImage(). */
    private rendering: Promise<void> | null = null;

    /** When the render behind `cachedImage` started - see `imageCurrentAt`. */
    private cachedImageAt = 0;

    /**
     * The moment `cachedImage` is known to be complete up to: every change
     * made before it is in the image.
     *
     * A client resyncing after a reconnect or a resize has to know this. It
     * replays the live stream from the moment it subscribed on top of the
     * snapshot, so a snapshot rendered *before* that moment loses whatever was
     * published in between - in neither the image nor the stream. A render
     * reads the buffer from its start onwards, so everything written before
     * the start is in it and that start is the answer, unless
     * nothing has changed since: then the image is current as of now, which
     * is what keeps a quiet canvas from looking stale forever.
     */
    public imageCurrentAt(): number {
        return this.dirty || this.rendering ? this.cachedImageAt : Date.now();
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

    /**
     * Crops a rectangle out of the canvas, named the way everything else is:
     * by coordinate, `end` exclusive. Callers bounds-check first.
     */
    public async buildRegion(
        startX: number,
        startY: number,
        endX: number,
        endY: number,
    ): Promise<Buffer> {
        const regionWidth = endX - startX;
        const regionHeight = endY - startY;

        // The one conversion; `colors` is a flat array and knows nothing else.
        const column = startX - this.minX;
        const row = startY - this.minY;

        const regionColors = new Uint8ClampedArray(
            regionWidth * regionHeight * this.bitPP,
        );
        for (let y = 0; y < regionHeight; y++) {
            const srcOffset = ((row + y) * this.width + column) * this.bitPP;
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
        } catch (err) {
            /* Cleared up front so placements made during the write are not
             * swallowed by it - but a failed write must not take the batch
             * with it, so put the ids back and let the next tick retry. Ids
             * are positions, so re-adding one that has since been repainted
             * just records the newer color. */
            for (const id of snapshot) this.changes.add(id);

            throw err;
        }

        /* Only after the write succeeds - a failed flush is retried, and
         * counting its ids twice would inflate whatever is listening.
         *
         * Outside the try, and that is the point. In it, a throw from this hook
         * ran the catch above and put a batch that is already on disk and
         * `datasync()`'d back into `this.changes`, so the next tick wrote a
         * second delta for it: `total_pixels_placed` inflated past what the
         * footer's checksum covers, and the same coordinates handed to the heat
         * map and the season aggregation twice. A retry is for a write that did
         * not happen.
         *
         * Caught on its own rather than left to propagate: this is a listener,
         * and a listener's bug should not fail the flush its caller is holding
         * the canvas lock for - `end()` would abandon a season seal over it, and
         * `expand()` a resize. */
        try {
            this.onFlush?.(snapshot);
        } catch (err) {
            if (this.logger)
                this.logger.error({ err }, "canvas.flush_hook_failed");
            else console.error("canvas.flush_hook_failed", err);
        }
    }

    /**
     * @param at when the placement happened, defaulting to now. Only a replay
     * passes this - it lets a recovered delta stamp its historical time without
     * a second write path.
     */
    public setPixel(pixel: Pixel, at: number | null = Date.now()) {
        const { color, ...data } = pixel;
        const key = pack(pixel.x, pixel.y);
        const next = { ...data, placedAt: at };

        this.setColor(pixel.x, pixel.y, color);
        this.emitWrite(key, this.pixels.get(key), next, true);
        this.pixels.set(key, next);
        this.changes.add(key);

        for (const watcher of this.writeWatchers) watcher.add(key);
    }

    /**
     * Collects the coordinate of every pixel *placed* from now until `stop()`.
     *
     * For a caller that reads the canvas in one place and decides about it in
     * another, with an unlocked stretch between: whatever was placed in that
     * stretch is newer than anything it read, and this is how it finds out
     * which coordinates those are. A revert is the one that needs it - see
     * `revertPixels`.
     *
     * Placements only: `restore` puts back what a recording already holds and
     * is not a player's move, so it is not reported. Keys are packed, like
     * `changes` - `pack(x, y)` names one. Every watch has to be stopped, or it
     * grows for as long as the process runs.
     */
    public watchWrites(): {
        keys: ReadonlySet<number>;
        stop: () => void;
        rebase: () => void;
    } {
        const keys = new Set<number>();

        this.writeWatchers.add(keys);

        return {
            keys,
            stop: () => void this.writeWatchers.delete(keys),
            /* Narrows the set to what the recording does not hold yet: the
             * writes since the last flush. Called under the lock straight
             * after a flush, it turns "written since the watch began" into
             * "written since the file was measured" - a write the flush took
             * to disk is in the file, and whoever reads the file sees it. */
            rebase: () => {
                keys.clear();
                for (const key of this.changes) keys.add(key);
            },
        };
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
                        x,
                        y,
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
    public getPixel(x: number, y: number) {
        return this.pixels.get(pack(x, y));
    }

    /** Whether the canvas currently covers this coordinate. */
    public contains(x: number, y: number) {
        return (
            Number.isInteger(x) &&
            Number.isInteger(y) &&
            x >= this.minX &&
            y >= this.minY &&
            x < this.minX + this.width &&
            y < this.minY + this.height
        );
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
        const key = pack(pixel.x, pixel.y);
        const next = { ...data, placedAt: at };

        this.setColor(pixel.x, pixel.y, color);
        this.emitWrite(key, this.pixels.get(key), next, false);
        this.pixels.set(key, next);
    }

    /* `onWrite` sits between the colour and the meta, so a throw from it left
     * the pixel half-written - and, in a placement, skipped the ack and the
     * broadcast for a pixel already on the canvas. Caught like `onFlush`: a
     * listener's failure is the listener's. */
    private emitWrite(
        key: number,
        prev: PixelMeta | undefined,
        next: PixelMeta | undefined,
        placed: boolean,
    ) {
        try {
            this.onWrite?.(key, prev, next, placed);
        } catch (err) {
            if (this.logger)
                this.logger.error({ err }, "canvas.write_hook_failed");
            else console.error("canvas.write_hook_failed", err);
        }
    }

    public setColor(x: number, y: number, color: number) {
        const index = this.startIndex(this.offsetOf(x, y));
        const [R, G, B] = translate.number(color);

        this.colors[index] = R;
        this.colors[index + 1] = G;
        this.colors[index + 2] = B;

        /* The one choke point every color change goes through - setPixel and
         * fillRegion call it, and so does the recording replay. */
        this.dirty = true;
    }

    public getColor(x: number, y: number) {
        const index = this.startIndex(this.offsetOf(x, y));

        /* Read the channels directly instead of slicing: keyframes scan every
         * pixel on the canvas, and a copy per pixel is a lot of garbage. */
        return (
            (this.colors[index]! << 16) |
            (this.colors[index + 1]! << 8) |
            this.colors[index + 2]!
        );
    }

    /**
     * Where a coordinate lives in the flat colour buffer.
     *
     * Private on purpose: this is the one place the canvas' internal
     * addressing exists, and where its corner happens to sit is nobody else's
     * concern. Everything public speaks `(x, y)`.
     */
    private offsetOf(x: number, y: number) {
        return (y - this.minY) * this.width + (x - this.minX);
    }

    private startIndex(point: number) {
        return point * this.bitPP;
    }
}
