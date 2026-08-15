import { mkdir, open, opendir, stat, truncate } from "fs/promises";
import type { FileHandle } from "fs/promises";
import { basename, join } from "path";
import Long from "long";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk, type Footer, type PixelData } from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";
import { readRecording, type RecordingDefect } from "./reader";
import { unpackX, unpackY } from "./coordinates";

/* molten.ore. 2 -> 3 when the header gained the game parameters, 3 -> 4 when
 * keyframes gained an origin and a sealed recording gained a Footer, 4 -> 5
 * when record.v1's size-on-header was retired and the spec was frozen, 5 -> 6
 * when a pixel started naming a coordinate instead of an offset into the
 * canvas.
 *
 * That last one is why this is load-bearing now rather than a diagnostic.
 * Every earlier break was refused structurally - a pre-v5 file has no sized
 * opening keyframe and stops every reader on its own - but v5 and v6 are
 * structurally identical and differ only in what the numbers inside a
 * `PixelData` mean. Nothing about the bytes gives that away, so a reader that
 * does not check this lays out a whole season wrong and renders it without
 * complaint. `molten`'s ReadHeader refuses a version it does not know. */
const FORMAT_VERSION = 6;

const EXTENSION = ".mltn";

// Only the "newest recording file" filename shape - epoch-ms timestamp plus the
// extension. Anything else in the recordings directory (stray files, partial
// writes with unexpected names, a leftover record.v1 .pbr) is ignored instead
// of being fed to parseInt.
const RECORDING_FILENAME = /^(\d+)\.mltn$/;

const toLong = (value: bigint | null | undefined): Long | undefined =>
    value != null ? Long.fromBigInt(value) : undefined;

const fromLong = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return BigInt(value);
    return value.toBigInt();
};

/**
 * Resolves one pixel's `PixelMeta.placedAt` from its chunk and its offset.
 *
 * `base` is sign-encoded: positive is a delta's flush time, negative is a
 * keyframe's bound, null is nothing known. The offset is measured from the
 * chunk's timestamp either way, so `Math.abs` is what lets a keyframe hand
 * down an *exact* time for the pixels it does know one for - the bound is only
 * the fallback for pixels it does not.
 */
const placedAtFrom = (
    base: number | null,
    offset: number | null | undefined,
): number | null => {
    if (base === null) return base;
    if (!offset) return base;

    const placed = Math.abs(base) - offset;

    // A corrupt or absurd offset must not push a placement before the epoch.
    return placed > 0 ? placed : base;
};

/**
 * Milliseconds back from `timestamp` that a pixel was actually placed, for
 * `PixelData.offset`.
 *
 * Undefined - which encodes as nothing at all - whenever there is no better
 * answer than the chunk's own timestamp: an unknown time, a bound rather than
 * an exact one (negative, see `PixelMeta.placedAt`), or a clock that moved
 * backwards between the placement and the flush.
 *
 * Also undefined for zero, since an offset of zero *is* the chunk timestamp
 * and spending a byte to say so is waste.
 */
const offsetFrom = (
    timestamp: number,
    placedAt: number | null,
): number | undefined => {
    if (placedAt === null || placedAt <= 0) return undefined;

    const offset = timestamp - placedAt;

    /* uint32 on the wire. A flush is seconds apart, so anything beyond a few
     * days is a clock jump rather than a real gap - drop it instead of
     * encoding a wrapped value. */
    if (offset <= 0 || offset > 0xffffffff) return undefined;

    return offset;
};

/**
 * What `recover()` decided about the file it just replayed.
 *
 * - `append` - it is this game's unfinished recording; carry on writing to it.
 * - `sealed` - it carries a `Footer`, so the season it records is over. The
 *   canvas it rebuilt still stands (that is what keeps a finished season on
 *   screen), but nothing may be written to the file again.
 * - `rejected` - it belongs to another game, or has no size at all. Roll a
 *   fresh recording instead.
 */
type RecoverOutcome = "append" | "sealed" | "rejected";

/**
 * The slice of a game that is fixed for a whole recording, and therefore
 * belongs in the header. Deliberately not `MongoGame` - the canvas module must
 * not depend on the game module, and canvas size is excluded because it can
 * change mid-recording (that is what a resize keyframe is for).
 */
export interface RecordingMeta {
    gameId: bigint;
    name: string;
    cooldown: number;
    startedAt: Date;
    endsAt: Date | null;
}

export class RecordingService {
    private file: FileHandle | null = null;

    /** Basename of the file currently being appended to. */
    public filename: string | null = null;

    /* Byte offset just past the last chunk that parsed cleanly, so a corrupt
     * or half-written tail can be cut off before the file is appended to. */
    private recoveredBytes = 0;

    /**
     * Pixel changes written across this recording's deltas, for the footer.
     *
     * Accumulated as we go rather than scanned off disk at the end: a season's
     * file is hundreds of megabytes and re-reading it to produce one number is
     * work that a counter does for free. `recover()` rebuilds it after a
     * crash, since it already walks every delta.
     *
     * Keyframes deliberately do not add to it - a keyframe restates pixels
     * their delta already counted, and counting both would report an expansion
     * as a burst of placements.
     */
    private totalPixelsPlaced = 0;

    private constructor(
        private readonly canvas: CanvasService,
        private readonly logger: FastifyBaseLogger,
    ) {}

    static async create(
        canvas: CanvasService,
        logger: FastifyBaseLogger,
        meta: RecordingMeta,
    ) {
        const service = new RecordingService(canvas, logger);
        await service.init(meta);
        return service;
    }

    private async init(meta: RecordingMeta) {
        await mkdir(config.recording.dir, { recursive: true });

        const lastFile = await this.findLastRecording(EXTENSION);

        const outcome = lastFile
            ? await this.recover(lastFile, meta)
            : "rejected";

        if (outcome === "append") {
            /* Anything past the last chunk that parsed is unreachable to every
             * reader, us and molten alike - and appending after it would bury
             * this session's deltas behind the same wall. Cut it off first. */
            await this.truncateTail(lastFile!);

            this.file = await open(lastFile!, "a");
            this.filename = basename(lastFile!);

            return;
        }

        /* Sealed: the canvas has been replayed out of the file and is what the
         * season finished as, which is what keeps the artwork on screen
         * between seasons - but the file itself is closed for good. Leaving
         * the handle null is the whole mechanism: every write path already
         * refuses without one, and rolling a fresh file instead would leave a
         * stray empty recording that the next boot would recover *over* the
         * finished season. `roll()` reopens things when the next game starts.
         */
        if (outcome === "sealed") return;

        await this.roll(meta);
    }

    /**
     * Drops a partially-written trailing chunk, so the file ends on a record
     * boundary and can be appended to.
     */
    private async truncateTail(filepath: string) {
        const { size } = await stat(filepath);
        if (size <= this.recoveredBytes) return;

        this.logger.warn(
            { file: basename(filepath), from: size, to: this.recoveredBytes },
            "recording.tail_truncated",
        );

        await truncate(filepath, this.recoveredBytes);
    }

    /**
     * Closes the current recording and starts a fresh one for `meta`. Called
     * when a new game begins; each game owns exactly one file.
     */
    public async roll(meta: RecordingMeta): Promise<string> {
        await this.close();

        const filename = `${Date.now()}${EXTENSION}`;
        const filepath = join(config.recording.dir, filename);

        this.file = await open(filepath, "a");
        this.filename = filename;

        // Per file, not per process - this one starts empty.
        this.totalPixelsPlaced = 0;

        await this.writeChunk(
            RecordingChunk.encode({
                header: {
                    version: FORMAT_VERSION,
                    name: meta.name,
                    startedAt: Long.fromNumber(meta.startedAt.getTime()),
                    gameId: Long.fromBigInt(meta.gameId),
                    cooldown: meta.cooldown,
                    endsAt: meta.endsAt
                        ? Long.fromNumber(meta.endsAt.getTime())
                        : undefined,
                },
            }).finish(),
        );

        /* The header no longer carries width/height, so the first keyframe of
         * a fresh recording establishes them instead. molten requires it to be
         * chunk #2 and refuses to render a file without it. */
        await this.writeKeyframe();

        this.logger.info(
            { file: filename, game: meta.gameId.toString() },
            "recording.rolled",
        );

        return filename;
    }

    private async findLastRecording(extension: string): Promise<string | null> {
        try {
            const dir = await opendir(config.recording.dir);
            let last: string | null = null;
            let lastTs = 0;

            for await (const entry of dir) {
                if (!entry.name.endsWith(extension)) continue;

                const match = entry.name.match(RECORDING_FILENAME);
                if (!match) {
                    this.logger.warn(
                        { file: entry.name },
                        "recording.skip_unrecognized_filename",
                    );
                    continue;
                }

                const ts = parseInt(match[1]!);
                if (ts > lastTs) {
                    lastTs = ts;
                    last = join(config.recording.dir, entry.name);
                }
            }

            return last;
        } catch {
            return null;
        }
    }

    /**
     * Streams the file and applies every chunk to the canvas in order.
     *
     * With periodic keyframes gone a recording is one header, one sizing
     * keyframe, one keyframe per resize, and deltas for everything else - so
     * there is nothing to skip ahead to and replaying the whole log *is* the
     * cheapest correct recovery. Applying as we read also means no
     * accumulator: the previous implementation buffered every delta in memory
     * so it could drop them if a later keyframe showed up.
     *
     * The recording is authoritative for canvas size here. A season may have
     * been expanded since it started, so the size in the database is only a
     * starting point; the last resize keyframe in the file is the truth.
     */
    private async recover(
        filepath: string,
        meta: RecordingMeta,
    ): Promise<RecoverOutcome> {
        let version: number | undefined;
        let name: string | undefined;
        let sized = false;
        let deltas = 0;
        let placed = 0;
        let resizes = 0;
        let footer: Footer | null = null;

        this.recoveredBytes = 0;

        for await (const chunk of this.readChunks(filepath)) {
            if (chunk.header) {
                version = chunk.header.version ?? undefined;
                name = chunk.header.name ?? undefined;

                /* Written by a build whose bytes mean something else. Refused
                 * here rather than read, for exactly the reason FORMAT_VERSION
                 * stopped being a diagnostic: v5 and v6 are structurally
                 * identical - same chunks, same field numbers, a sized opening
                 * keyframe and all - and differ only in what the two numbers
                 * inside a PixelData mean. Nothing about the framing catches
                 * it, so without this a v5 file replays cleanly into a canvas
                 * that is quietly wrong, and `attach()` then writes that
                 * wrongness into the game document.
                 *
                 * Not a range: a *newer* file is refused too. This build has
                 * no way to know what a later version added, and rolling back
                 * to it after a redeploy is exactly when that matters.
                 *
                 * A pre-v2 file has no version field at all and reads as 0,
                 * which is refused - correctly, since those predate everything
                 * this reader knows how to do. */
                if (version !== FORMAT_VERSION) {
                    this.logger.warn(
                        {
                            file: basename(filepath),
                            recorded: version ?? null,
                            reads: FORMAT_VERSION,
                        },
                        "recording.recover_unknown_version",
                    );

                    return "rejected";
                }

                /* Belongs to a different game. That happens when the database
                 * was reset or restored out from under the recordings
                 * directory - replaying it would resurrect a dead season's art
                 * and, via attach()'s size reconcile, its dimensions too. The
                 * header is chunk #1, so bailing here has mutated nothing.
                 * Legacy files carry no game id and are still trusted. */
                const gameId = fromLong(chunk.header.gameId);

                if (gameId !== null && gameId !== meta.gameId) {
                    this.logger.warn(
                        {
                            file: basename(filepath),
                            recorded: gameId.toString(),
                            current: meta.gameId.toString(),
                        },
                        "recording.recover_foreign_game",
                    );

                    return "rejected";
                }

                continue;
            }

            if (chunk.keyframe) {
                const { width, height, pixels } = chunk.keyframe;

                if (width != null && height != null) {
                    /* Matches molten's State.Resize: a sized keyframe starts
                     * from a blank canvas and carries everything that should
                     * survive, so it is safe (and required) to wipe first.
                     *
                     * The corner comes off the same chunk, because a size on
                     * its own does not locate the canvas and the pixels cannot
                     * imply it - a keyframe skips white ones. Absent means
                     * zero, which is right for the opening keyframe of any
                     * season. */
                    this.canvas.reset(width, height, {
                        x: chunk.keyframe.minX ?? 0,
                        y: chunk.keyframe.minY ?? 0,
                    });

                    if (sized) resizes++;
                    sized = true;
                }

                /* A keyframe cannot say when a pixel with no offset of its own
                 * was painted, but it does prove it existed by the time the
                 * keyframe was written - so hand down its own timestamp as an
                 * upper bound (negative, see PixelMeta.placedAt) rather than
                 * nothing. Pixels that do carry an offset get an exact time
                 * back out of it; see placedAtFrom. */
                const bound = fromLong(chunk.keyframe.timestamp);

                this.applyPixels(pixels, bound ? -Number(bound) : null);
                continue;
            }

            if (chunk.footer) {
                /* The recording is sealed, and everything the writer knew is
                 * already applied - stop here rather than trusting whatever
                 * follows a chunk that claims to be last. */
                footer = chunk.footer;
                break;
            }

            if (chunk.delta) {
                /* The chunk timestamp is the flush; each pixel's own offset
                 * counts back from it to when it was really painted. Deltas
                 * replayed after a keyframe are what put exact times back onto
                 * the pixels it could only bound. */
                const at = fromLong(chunk.delta.timestamp);

                /* `timestamp` has implicit presence, so 0 and "absent" are
                 * the same bytes and nothing can tell them apart. Read as 0 it
                 * would claim the pixels were placed at the epoch; read as
                 * null it says the time is unknown, which is the only honest
                 * reading and the one every consumer already handles. */
                this.applyPixels(chunk.delta.changes, at ? Number(at) : null);
                deltas++;
                placed += chunk.delta.changes?.length ?? 0;
            }
        }

        if (!sized) {
            /* molten's format.ReadHeader refuses such a file too, so nothing
             * may be appended to it - roll a fresh recording instead of
             * extending one no renderer will ever read.
             *
             * Unlike the game_id rejection above, this one is decided at the
             * *end* of the replay, so the canvas is already holding whatever
             * the file described. That is deliberate and it is what carries a
             * pre-v5 season across: the fresh recording opens with a keyframe
             * of the canvas as it stands, so the artwork survives even though
             * its history does not. Resetting here instead would blank a
             * running season on the first boot after this file became
             * unreadable. */
            this.logger.error(
                { file: basename(filepath) },
                "recording.recover_missing_initial_keyframe",
            );

            return "rejected";
        }

        /* Free after a crash: the counter the footer needs is the sum of every
         * delta, and this walk just visited all of them. */
        this.totalPixelsPlaced = placed;

        this.logger.info(
            {
                file: basename(filepath),
                version,
                name,
                deltas,
                placed,
                resizes,
                sealed: footer !== null,
                width: this.canvas.width,
                height: this.canvas.height,
                corner: `${this.canvas.minX},${this.canvas.minY}`,
            },
            "recording.recovered",
        );

        if (!footer) return "append";

        await this.verifyFooter(filepath, footer, placed);

        return "sealed";
    }

    /**
     * Checks a sealed recording against what replaying it produced.
     *
     * Nothing here changes the outcome - the canvas is already rebuilt and a
     * finished season's file is closed either way. It exists because a
     * mismatch is the one signal that this reader and the writer disagree
     * about what the format means, and the alternative to logging it is
     * finding out from a rendered video months later.
     */
    private async verifyFooter(
        filepath: string,
        footer: Footer,
        placed: number,
    ) {
        const file = basename(filepath);

        /* The footer claims to be the last chunk. Bytes after it are not a
         * tail we can trim - we are not appending to this file - but they mean
         * something wrote after the seal, and that is worth saying out loud. */
        const { size } = await stat(filepath);

        if (size > this.recoveredBytes) {
            this.logger.error(
                { file, footerEnds: this.recoveredBytes, size },
                "recording.footer_not_last_chunk",
            );
        }

        const recorded = fromLong(footer.totalPixelsPlaced);

        if (recorded !== null && recorded !== BigInt(placed)) {
            this.logger.error(
                { file, recorded: recorded.toString(), replayed: placed },
                "recording.footer_pixel_count_mismatch",
            );
        }

        const checksum = fromLong(footer.canvasChecksum);
        const replayed = this.canvas.checksum();

        if (checksum !== null && checksum !== replayed) {
            this.logger.error(
                {
                    file,
                    recorded: checksum.toString(16),
                    replayed: replayed.toString(16),
                },
                "recording.footer_checksum_mismatch",
            );
        }
    }

    /**
     * @param at the chunk's own timestamp, sign-encoded the way
     * `PixelMeta.placedAt` is - positive for a delta's flush time, negative
     * for the bound a keyframe can offer, null when it can offer nothing.
     *
     * A delta's pixels each carry an offset back from that flush, so they end
     * up with their real placement time rather than sharing the flush's.
     * Keyframe pixels have no offset: their contents were painted at arbitrary
     * points in the past, and the keyframe only proves they existed by then.
     */
    private applyPixels(
        pixels: PixelData[] | null | undefined,
        at: number | null,
    ) {
        for (const pixel of pixels ?? []) {
            /* Unreachable at runtime - non-optional proto3 scalars decode to 0,
             * never null - but the generated $Properties types both as
             * optional, so this is the narrowing that keeps them numbers. */
            if (pixel.x == null || pixel.y == null || pixel.color == null)
                continue;

            // Out of bounds for the size the recording itself declared.
            if (!this.canvas.contains(pixel.x, pixel.y)) continue;

            /* Through `restore` rather than by mutating what `getPixel`
             * returns: a blank pixel has nothing stored to mutate now that
             * `pixels` is sparse, and this is the path that puts the first
             * paint on one. */
            this.canvas.restore(
                {
                    x: pixel.x,
                    y: pixel.y,
                    color: pixel.color,
                    author: fromLong(pixel.author),
                    tag: fromLong(pixel.tag),
                },
                placedAtFrom(at, pixel.offset),
            );
        }
    }

    /**
     * Yields decoded chunks, tracking how far the file parsed cleanly.
     *
     * The parsing itself lives in `reader.ts` so the stats job (and, later,
     * rollback and time travel) can stream a recording without touching
     * recovery state. `recoveredBytes` is the one thing that stays here:
     * `truncateTail` cuts the file at exactly the point this stops.
     */
    private async *readChunks(filepath: string) {
        this.recoveredBytes = 0;

        const defects: Record<RecordingDefect, string> = {
            length: "recording.corrupt_chunk_length",
            decode: "recording.corrupt_chunk",
            trailing: "recording.truncated_tail",
        };

        for await (const entry of readRecording(filepath, {
            onDefect: (defect, detail) =>
                this.logger.warn(detail, defects[defect]),
        })) {
            this.recoveredBytes = entry.offset + entry.size;

            yield entry.chunk;
        }
    }

    public async writeDelta(changedPixelIds: Set<number>) {
        if (!changedPixelIds.size) return;

        if (!this.file) {
            this.logger.error(
                { pixelCount: changedPixelIds.size },
                "recording.write_skipped_no_file_handle",
            );
            return;
        }

        /* Captured once, and the same value goes on the chunk: every offset
         * below is measured against exactly this instant. */
        const timestamp = Date.now();

        const changes = Array.from(changedPixelIds).map((id) => {
            /* Every id in here arrived through `setPixel`, which stores a
             * meta alongside the colour - so this is present. Defaulted
             * rather than asserted anyway: one pixel recorded without its
             * author is a smaller loss than a flush that throws and takes the
             * whole delta with it. */
            const x = unpackX(id);
            const y = unpackY(id);
            const pixel = this.canvas.getPixel(x, y);

            return {
                x,
                y,
                color: this.canvas.getColor(x, y),
                author: toLong(pixel?.author ?? null),
                tag: toLong(pixel?.tag ?? null),
                offset: offsetFrom(timestamp, pixel?.placedAt ?? null),
            };
        });

        await this.writeChunk(
            RecordingChunk.encode({
                delta: {
                    timestamp: Long.fromNumber(timestamp),
                    changes,
                },
            }).finish(),
        );

        this.totalPixelsPlaced += changes.length;

        /* Keyframes used to be the only fsync point, at up to ten minutes
         * apart. Deltas are written once per config.syncTime, so syncing here
         * costs one flush every 15s and bounds crash loss to a single tick. */
        await this.file.datasync();
    }

    /**
     * Records a canvas expansion. A sized keyframe is molten's *only* resize
     * signal - the renderer cuts a new video segment for it and rebuilds its
     * image from scratch, so this chunk has to carry the full canvas.
     *
     * Call this after CanvasService.resize(), with the pending deltas already
     * flushed - a delta and a keyframe both describe the canvas as of their own
     * timestamp, and a flush landing after this one would restate pixels the
     * keyframe has just carried.
     */
    public async writeResize() {
        await this.writeKeyframe();
    }

    /**
     * Pixels worth recording: everything a blank canvas would not already
     * have. molten fills a resized canvas with white, so white pixels nobody
     * has touched are pure padding.
     *
     * @param timestamp the enclosing chunk's own timestamp, which every offset
     * below counts back from - so it has to be the value the chunk is actually
     * written with, not a second `Date.now()`.
     *
     * The offsets are what keep an expansion from flattening the season's
     * history: a keyframe restates the whole canvas, and without them every
     * pixel in it comes back from a replay bounded by the moment of the
     * expansion rather than stamped with when it was really painted.
     */
    private sparsePixels(timestamp: number) {
        const pixels: PixelData[] = [];

        for (const [, pixel] of this.canvas.pixels) {
            const color = this.canvas.getColor(pixel.x, pixel.y);

            if (
                pixel.author === null &&
                pixel.tag === null &&
                color === 0xffffff
            )
                continue;

            pixels.push({
                x: pixel.x,
                y: pixel.y,
                color,
                author: toLong(pixel.author),
                tag: toLong(pixel.tag),
                /* Undefined for a pixel whose own time is only a bound - see
                 * offsetFrom. An offset says "exactly this long ago", and
                 * there is no way to write a bound as one. */
                offset: offsetFrom(timestamp, pixel.placedAt),
            });
        }

        return pixels;
    }

    /**
     * Writes a keyframe stamped with the canvas dimensions.
     *
     * Every keyframe this format still emits is a sized one - the opening
     * keyframe of a recording and a resize, nothing else. molten reads *any*
     * sized keyframe as a resize and cuts a new video segment for it, which is
     * exactly why there is no unsized variant to call by mistake.
     */
    private async writeKeyframe() {
        if (!this.file) {
            this.logger.error({}, "recording.write_skipped_no_file_handle");
            return;
        }

        // One instant for the chunk and for every offset measured against it.
        const timestamp = Date.now();

        await this.writeChunk(
            RecordingChunk.encode({
                keyframe: {
                    timestamp: Long.fromNumber(timestamp),
                    pixels: this.sparsePixels(timestamp),
                    width: this.canvas.width,
                    height: this.canvas.height,
                    /* Under the same rule as the size, and for the same
                     * reason: a sparse keyframe's pixels do not imply the
                     * canvas they belong to, so the canvas has to say where it
                     * is as well as how big. */
                    minX: this.canvas.minX,
                    minY: this.canvas.minY,
                },
            }).finish(),
        );

        await this.file.datasync();
    }

    private async writeChunk(data: Uint8Array) {
        if (!this.file) {
            this.logger.error(
                { bytes: data.byteLength },
                "recording.chunk_dropped_no_file_handle",
            );
            return;
        }

        const buf = Buffer.allocUnsafe(4 + data.byteLength);

        buf.writeUInt32BE(data.byteLength);
        buf.set(data, 4);

        await this.file.write(buf);
    }

    /**
     * Releases the file without claiming the recording is over.
     *
     * A shutdown, a redeploy and a crash all look the same from inside the
     * file after this, which is the point: the season may well still be
     * running, and the next boot has to be free to pick the recording back up.
     * `finalize()` is the one that says otherwise.
     */
    async close() {
        if (!this.file) return;

        await this.file.datasync();
        await this.file.close();

        this.file = null;
        this.filename = null;
    }

    /**
     * Seals the recording: writes the `Footer` and closes.
     *
     * Called only from where the season is genuinely over
     * (`GameService.end()`). The footer is the only thing that distinguishes a
     * finished recording from an interrupted one - both otherwise just stop
     * after a valid chunk - so writing it anywhere a process might merely be
     * going away would make the marker mean nothing.
     *
     * `recover()` refuses to append to a sealed file, so this is one-way.
     */
    public async finalize() {
        if (!this.file) return;

        const timestamp = Date.now();
        const checksum = this.canvas.checksum();

        await this.writeChunk(
            RecordingChunk.encode({
                footer: {
                    timestamp: Long.fromNumber(timestamp),
                    totalPixelsPlaced: Long.fromNumber(this.totalPixelsPlaced),
                    /* Unsigned: xxHash64 fills all 64 bits, and a signed Long
                     * would round-trip half of them as a negative. */
                    canvasChecksum: Long.fromBigInt(checksum, true),
                },
            }).finish(),
        );

        this.logger.info(
            {
                file: this.filename,
                totalPixelsPlaced: this.totalPixelsPlaced,
                checksum: checksum.toString(16),
            },
            "recording.finalized",
        );

        await this.close();
    }
}
