import { mkdir, open, opendir, rename, stat, truncate } from "fs/promises";
import type { FileHandle } from "fs/promises";
import { basename, join } from "path";
import Long from "long";
import type { FastifyBaseLogger } from "fastify";
import {
    RecordingChunk,
    RecoverChunk,
    type Footer,
    type PixelData,
} from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";
import { MAX_CHUNK_SIZE, readRecording, type RecordingDefect } from "./reader";
import { unpackX, unpackY } from "./coordinates";

/* molten.ore. 2 -> 3 when the header gained the game parameters, 3 -> 4 when
 * keyframes gained an origin and a sealed recording gained a Footer, 4 -> 5
 * when record.v1's size-on-header was retired and the spec was frozen, 5 -> 6
 * when a pixel started naming a coordinate instead of an offset into the
 * canvas, 6 -> 7 when a resize stopped restating the canvas and became a chunk
 * of its own, 7 -> 8 when the timestamp moved off each payload and onto the
 * chunk that carries it.
 *
 * That last one is why this is load-bearing now rather than a diagnostic.
 * Every earlier break was refused structurally - a pre-v5 file has no sized
 * opening keyframe and stops every reader on its own - but v5 and v6 are
 * structurally identical and differ only in what the numbers inside a
 * `PixelData` mean. Nothing about the bytes gives that away, so a reader that
 * does not check this lays out a whole season wrong and renders it without
 * complaint. `molten`'s ReadHeader refuses a version it does not know. */
const FORMAT_VERSION = 8;

const EXTENSION = ".mltn";

/**
 * Schema version of the snapshot beside a recording - see ./recover.proto.
 *
 * Deliberately its own number, not FORMAT_VERSION. They mean different things:
 * a recording this build cannot read is an error and stops the boot, a
 * snapshot it cannot read is a cache miss and costs a full replay. Sharing one
 * number would make a format bump silently throw away every cache, and a cache
 * bump impossible to express.
 */
const RECOVER_VERSION = 1;

// Written beside `<name>.mltn`, so which recording a snapshot belongs to is a
// fact about its name rather than a field anyone can get wrong.
const RECOVER_SUFFIX = ".recover";

/* Pixels per keyframe chunk in a snapshot. A PixelData runs to ~34 bytes, so
 * this is a comfortable fraction of the 64 MiB every reader here caps a chunk
 * at - the point being that a canvas is split rather than refused, so the
 * ceiling never becomes a bound on how large a canvas may be. */
const SNAPSHOT_PIXELS = 500_000;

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

    /* `== null`, not falsy: an offset of **zero** is a claim - "exactly at the
     * chunk's timestamp" - and it is the only way a bound-carrying chunk can
     * hand back an exact time for a pixel painted in the same millisecond it
     * was written. Read as absent it would downgrade that pixel to a bound. */
    if (offset == null) return base;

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
 * Zero is written rather than dropped. It costs a byte to say "exactly at the
 * chunk's timestamp", and against a delta - whose own timestamp is already an
 * exact time - that byte buys nothing. Against a snapshot it buys the
 * difference between an exact time and a bound, because a snapshot hands its
 * timestamp down as "no later than", and only an offset can sharpen that. A
 * pixel painted inside the same millisecond as its flush is rare enough that
 * the byte is not worth a second encoding rule.
 */
const offsetFrom = (
    timestamp: number,
    placedAt: number | null,
): number | undefined => {
    if (placedAt === null || placedAt <= 0) return undefined;

    const offset = timestamp - placedAt;

    /**
     * uint32 on the wire, so ~49.7 days. What that means depends on who is
     * asking, and the two callers are very different:
     *
     * - a **delta** spans one flush window, seconds. An offset past the
     *   ceiling there is a clock jump, not a real gap, and dropping it is the
     *   only honest answer.
     * - a **snapshot** restates the whole canvas, so its offsets span the
     *   season so far. Past 49.7 days they are ordinary old pixels, and
     *   dropping the offset costs them their exact time: they come back
     *   bounded by the moment the snapshot was written.
     *
     * That second case is the only thing still producing a bound - a keyframe
     * hands down an exact time for every pixel it *can* offset, which is every
     * pixel the writer knows one for. It is left as it is because the
     * degradation is honest and the seasons that reach it are hypothetical;
     * the fix, if one is ever wanted, is for the snapshot to carry absolute
     * times rather than borrowing the delta's relative encoding. It is our own
     * cache, so it can afford the bytes.
     *
     * A *negative* offset is the clock having gone backwards between the
     * placement and the flush, which is equally not a time this can express.
     */
    if (offset < 0 || offset > 0xffffffff) return undefined;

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

    /* Bytes written to the current recording. Tracked rather than stat'd,
     * because a snapshot has to name an offset that is exactly a chunk
     * boundary and only the writer knows where those are. */
    private writtenBytes = 0;

    /* When the last snapshot was taken, so `snapshotMs` means what it says
     * regardless of how often a flush happens to land. */
    private snapshotAt = 0;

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

            /* Where the file actually ends after the truncate above - the
             * offset a snapshot names has to be a real chunk boundary in the
             * file as it stands, not as it was before the tail came off. */
            this.writtenBytes = this.recoveredBytes;
            this.snapshotAt = Date.now();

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

        /* Before the first chunk goes in, not after: a snapshot names a byte
         * offset, and a counter reset once the header and the opening window
         * were already written would name one short by exactly those two
         * chunks - an offset landing inside a chunk rather than on a boundary. */
        this.writtenBytes = 0;
        this.snapshotAt = Date.now();

        await this.writeChunk(
            RecordingChunk.encode({
                /* The header's own chunk timestamp: when this recording was
                 * opened, which `started_at` below is not - that is when the
                 * *season* started, and a recording rolled mid-season has the
                 * two days apart. Until the timestamp moved onto the chunk
                 * there was nowhere to say so. */
                timestamp: Long.fromNumber(Date.now()),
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

        /* The header cannot carry a size, since a size can change mid-file, so
         * the opening Resize establishes the window instead. molten requires it
         * to be chunk #2 and refuses to read a file without it. */
        await this.writeWindow();

        /* A fresh recording starts at zero on both counters, and any snapshot
         * beside the *old* file is now describing a season that is over. It is
         * named after that file, so it cannot be mistaken for this one - it is
         * dropped because leaving it costs disk for nothing. */
        this.writtenBytes = 0;
        this.snapshotAt = Date.now();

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

        /* Where the delta replay picks up. Zero means "from the top", which is
         * every boot without a usable snapshot beside the file. */
        let resumeAt = 0;
        let consulted = false;

        this.recoveredBytes = 0;

        /* Two passes over the same reader. The first stops at the header,
         * because nothing about a file should be acted on before it has said
         * who it is; the second replays from wherever that left the cursor -
         * byte 0 without a snapshot, or past everything the snapshot already
         * accounts for with one. */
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

                /* Only now, with the file's identity and version vouched
                 * for, is a snapshot beside it worth reading: it describes
                 * *this* recording, and trusting it before knowing that would
                 * be trusting a cache to say who its own file is.
                 *
                 * Consulted once. The replay below starts over from byte 0
                 * when there is nothing to resume from, and would otherwise
                 * meet this header a second time. */
                if (!consulted) {
                    consulted = true;

                    const snapshot = await this.applySnapshot(filepath);

                    if (snapshot) {
                        resumeAt = snapshot.offset;
                        placed = snapshot.placed;
                        sized = true;
                    }

                    break;
                }

                continue;
            }

            break;
        }

        for await (const chunk of this.readChunks(filepath, resumeAt)) {
            // Already vouched for above; the replay only cares about state.
            if (chunk.header) continue;

            if (chunk.resize) {
                const { width, height } = chunk.resize;

                /* Moved onto the new window, not rebuilt into it. Everything
                 * the replay already holds keeps its coordinate, so there is
                 * nothing to restate - which is why this chunk carries no
                 * pixels and why the opening one, on a blank canvas, is
                 * twenty bytes. `reframe` drops whatever a cut put outside. */
                this.canvas.reframe(
                    width ?? 0,
                    height ?? 0,
                    chunk.resize.minX ?? 0,
                    chunk.resize.minY ?? 0,
                );

                if (sized) resizes++;
                sized = true;

                continue;
            }

            if (chunk.keyframe) {
                const { pixels } = chunk.keyframe;

                /* Handed down as a *bound* (negative, see PixelMeta.placedAt),
                 * which is what a pixel gets only if the keyframe could not
                 * offset it - and it can offset every pixel the writer knew an
                 * exact time for. So this is the fallback, not the rule: the
                 * rule is that `placedAtFrom` turns base + offset back into
                 * the exact instant the pixel was really painted. */
                const bound = fromLong(chunk.timestamp);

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
                const at = fromLong(chunk.timestamp);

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
         * delta, and this walk just visited all of them - or, with a snapshot,
         * the ones after it plus what the snapshot carried. */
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
    private async *readChunks(filepath: string, start = 0) {
        this.recoveredBytes = start;

        const defects: Record<RecordingDefect, string> = {
            length: "recording.corrupt_chunk_length",
            decode: "recording.corrupt_chunk",
            trailing: "recording.truncated_tail",
        };

        for await (const entry of readRecording(filepath, {
            start,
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
                timestamp: Long.fromNumber(timestamp),
                delta: { changes },
            }).finish(),
        );

        this.totalPixelsPlaced += changes.length;

        /* Keyframes used to be the only fsync point, at up to ten minutes
         * apart. Deltas are written once per config.syncTime, so syncing here
         * costs one flush every 15s and bounds crash loss to a single tick. */
        await this.file.datasync();

        /* After the fsync, so the offset the snapshot names is one the
         * recording is already durable up to - a snapshot pointing past what
         * survived a crash would be discarded on the next boot, which is safe
         * but wastes the thing it exists for. */
        if (
            config.recording.snapshotMs &&
            timestamp - this.snapshotAt >= config.recording.snapshotMs
        )
            await this.writeSnapshot();
    }

    /**
     * Records a change to the canvas' window - an expansion, or a mode cutting
     * it down. molten reads it as a resize and cuts a new video segment, since
     * an encoder cannot change frame size mid-stream.
     *
     * Call this after CanvasService.resize(), with the pending deltas already
     * flushed: a delta describes the canvas as of its own timestamp, and one
     * landing after this would be read against the new window.
     */
    public async writeResize() {
        await this.writeWindow();
    }

    /**
     * Pixels worth writing into a snapshot: everything a blank canvas would
     * not already have. A reader fills a fresh canvas with white, so white
     * pixels nobody has touched are pure padding.
     *
     * @param timestamp the enclosing chunk's own timestamp, which every offset
     * below counts back from - so it has to be the value the chunk is actually
     * written with, not a second `Date.now()`.
     *
     * The offsets are what keep a snapshot from flattening the season's
     * history: it restates the whole canvas, and without them every pixel in
     * it comes back from a recovery bounded by the moment the snapshot was
     * taken rather than stamped with when it was really painted.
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

    /** Path of the snapshot beside a recording. */
    private recoverPath(filepath: string) {
        return filepath + RECOVER_SUFFIX;
    }

    /**
     * Writes the canvas beside the recording, so the next boot replays only
     * what came after it.
     *
     * Called from the flush path once `snapshotMs` has elapsed. Everything it
     * reads off the canvas is read synchronously, under the caller's
     * `exclusive()` hold, because a canvas half-written into a snapshot is a
     * canvas that recovers wrong - and the encode and the write, which are the
     * slow parts, happen after.
     *
     * Written to a temporary path and renamed over the old one. A snapshot
     * interrupted halfway is not a shorter snapshot, it is a plausible file
     * describing a canvas that never existed; rename is what makes the
     * replacement atomic to a reader.
     *
     * Every failure here is swallowed and logged. A missing snapshot costs a
     * slower boot and nothing else, which is the whole reason this is safe to
     * put on the flush path at all.
     */
    private async writeSnapshot() {
        if (!this.filename || !config.recording.snapshotMs) return;

        const path = join(config.recording.dir, this.filename);
        const offset = this.writtenBytes;
        const placed = this.totalPixelsPlaced;
        const timestamp = Date.now();

        // Under the caller's lock; see above.
        const pixels = this.sparsePixels(timestamp);
        const window = {
            width: this.canvas.width,
            height: this.canvas.height,
            minX: this.canvas.minX,
            minY: this.canvas.minY,
        };

        this.snapshotAt = timestamp;

        try {
            const chunks: Uint8Array[] = [
                RecoverChunk.encode({
                    point: {
                        version: RECOVER_VERSION,
                        timestamp: Long.fromNumber(timestamp),
                        byteOffset: Long.fromNumber(offset),
                        totalPixelsPlaced: Long.fromNumber(placed),
                    },
                }).finish(),
                RecoverChunk.encode({ resize: window }).finish(),
            ];

            /* Split rather than refused: one chunk is capped at 64 MiB by
             * every reader here, and a keyframe carries contents only, so
             * applying several in a row is exactly applying one. */
            for (let at = 0; at < pixels.length; at += SNAPSHOT_PIXELS) {
                chunks.push(
                    RecoverChunk.encode({
                        keyframe: {
                            pixels: pixels.slice(at, at + SNAPSHOT_PIXELS),
                        },
                    }).finish(),
                );
            }

            const framed = chunks.map((chunk) => {
                const buf = Buffer.allocUnsafe(4 + chunk.byteLength);

                buf.writeUInt32BE(chunk.byteLength);
                buf.set(chunk, 4);

                return buf;
            });

            const temporary = `${this.recoverPath(path)}.${timestamp}`;

            await Bun.write(temporary, new Blob(framed));
            await rename(temporary, this.recoverPath(path));

            this.logger.debug(
                { file: this.filename, offset, pixels: pixels.length },
                "recording.snapshot_written",
            );
        } catch (err) {
            this.logger.warn(
                { err, file: this.filename },
                "recording.snapshot_failed",
            );
        }
    }

    /**
     * Reads the snapshot beside a recording, if there is one worth trusting.
     *
     * Returns null for every kind of doubt - absent, from another build, or
     * naming an offset the recording does not reach - and null costs a full
     * replay and nothing else. That asymmetry is the whole design: a snapshot
     * can only ever make a boot faster, never make it wrong.
     */
    private async readSnapshot(filepath: string, size: number) {
        if (!config.recording.snapshotMs) return null;

        let bytes: Buffer;

        try {
            bytes = await Bun.file(this.recoverPath(filepath))
                .bytes()
                .then(Buffer.from);
        } catch {
            // No snapshot, which is the ordinary state of a fresh recording.
            return null;
        }

        const pixels: PixelData[] = [];
        let point: { offset: number; placed: number; at: number } | null = null;
        let window: {
            width: number;
            height: number;
            minX: number;
            minY: number;
        } | null = null;

        let at = 0;

        while (at + 4 <= bytes.length) {
            const length = bytes.readUInt32BE(at);
            at += 4;

            if (!length || at + length > bytes.length) break;

            let chunk;
            try {
                chunk = RecoverChunk.decode(bytes.subarray(at, at + length));
            } catch {
                break;
            }
            at += length;

            if (chunk.point) {
                /* A cache from a build that meant something else by these
                 * bytes. Discarded rather than refused - see RECOVER_VERSION. */
                if (chunk.point.version !== RECOVER_VERSION) return null;

                point = {
                    offset: Number(chunk.point.byteOffset ?? 0),
                    placed: Number(chunk.point.totalPixelsPlaced ?? 0),
                    /* Every pixel's `offset` was measured back from this, so
                     * applying the snapshot against any other instant silently
                     * relocates the whole season's placement times. */
                    at: Number(fromLong(chunk.point.timestamp) ?? 0n),
                };
            }

            if (chunk.resize)
                window = {
                    width: chunk.resize.width ?? 0,
                    height: chunk.resize.height ?? 0,
                    minX: chunk.resize.minX ?? 0,
                    minY: chunk.resize.minY ?? 0,
                };

            if (chunk.keyframe) pixels.push(...(chunk.keyframe.pixels ?? []));
        }

        if (!point || !window || !window.width) return null;

        /**
         * The offset has to be a chunk boundary, and nothing but the file can
         * confirm that.
         *
         * Past the end is the obvious way to be wrong: a crash leaves a
         * half-written tail, `init()` truncates it away, and truncation moves
         * the end of the file backwards past an offset already recorded. The
         * quieter way is an offset that is merely *not a boundary* - the
         * framing is self-delimiting forwards only, so resuming inside a chunk
         * reads its body as a length prefix and gets a plausible enormous
         * number rather than an error.
         *
         * That mattered more than it sounds: a resumed replay that fell over
         * left `recoveredBytes` short, and `init()` truncates the recording to
         * `recoveredBytes`. A bad offset did not cost a slow boot, it cost the
         * end of the season. Probed here so that it costs neither.
         */
        if (!(await this.isChunkBoundary(filepath, point.offset, size))) {
            this.logger.warn(
                { file: basename(filepath), offset: point.offset, size },
                "recording.snapshot_offset_unusable",
            );

            return null;
        }

        return { ...point, window, pixels };
    }

    /**
     * Whether a chunk starts exactly at `offset`.
     *
     * The end of the file counts: a snapshot taken after the last delta names
     * the end, and there is simply nothing left to replay.
     */
    private async isChunkBoundary(
        filepath: string,
        offset: number,
        size: number,
    ) {
        if (offset > size) return false;
        if (offset === size) return true;
        if (offset + 4 > size) return false;

        const handle = await open(filepath, "r").catch(() => null);
        if (!handle) return false;

        try {
            const prefix = Buffer.allocUnsafe(4);
            await handle.read(prefix, 0, 4, offset);

            const length = prefix.readUInt32BE(0);

            // The same bounds every reader here treats as corruption.
            if (!length || length > MAX_CHUNK_SIZE) return false;
            if (offset + 4 + length > size) return false;

            /* Length alone can be plausible by accident, so the body has to
             * decode as well. Together those are enough: a mid-chunk offset
             * that survives both is not something a real file produces. */
            const body = Buffer.allocUnsafe(length);
            await handle.read(body, 0, length, offset + 4);

            RecordingChunk.decode(body);

            return true;
        } catch {
            return false;
        } finally {
            await handle.close();
        }
    }

    /**
     * Puts the canvas into the state a snapshot describes, if one is worth
     * trusting, and says where the recording should be picked up from.
     *
     * Null for every kind of doubt, and null costs a full replay - which is
     * the property that makes this safe to have at all. A snapshot can make a
     * boot faster; it has no way to make one wrong.
     */
    private async applySnapshot(filepath: string) {
        const size = await stat(filepath).then(
            (info) => info.size,
            () => 0,
        );

        const snapshot = await this.readSnapshot(filepath, size);
        if (!snapshot) return null;

        const { window, pixels, offset, placed, at } = snapshot;

        this.canvas.reset(window.width, window.height, {
            x: window.minX,
            y: window.minY,
        });

        /* The same call the replay makes for a keyframe, with the same bound,
         * and against the snapshot's *own* timestamp rather than now: a pixel's
         * `offset` counts back from the moment the snapshot was written, so any
         * other base moves the whole season's placement times by the age of the
         * cache. A snapshot proves a pixel existed by then, and says when it
         * was really painted only where it carried an offset. */
        this.applyPixels(pixels, at ? -at : null);

        this.logger.info(
            {
                file: basename(filepath),
                offset,
                of: size,
                pixels: pixels.length,
                skipped: `${((offset / (size || 1)) * 100) | 0}%`,
            },
            "recording.snapshot_applied",
        );

        return { offset, placed };
    }

    /**
     * Writes the canvas' window: how big it is and where it sits.
     *
     * Twenty bytes, and it used to be the whole painted canvas. A resize was a
     * `Keyframe` restating everything, because a pixel was addressed by an
     * offset into the canvas and a resize moved every offset - so a reader had
     * to be handed the lot again. On a real season that cost 91% of the file.
     *
     * Now a coordinate means the same pixel on both sides, so a reader keeps
     * what it holds and moves it into the new window. The only thing it cannot
     * work out for itself is the window.
     */
    private async writeWindow() {
        if (!this.file) {
            this.logger.error({}, "recording.write_skipped_no_file_handle");
            return;
        }

        await this.writeChunk(
            RecordingChunk.encode({
                timestamp: Long.fromNumber(Date.now()),
                resize: {
                    width: this.canvas.width,
                    height: this.canvas.height,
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

        /* Counted here and nowhere else: a snapshot names a byte offset, and
         * it has to be a chunk boundary. The framing is self-delimiting
         * forwards only, so an offset landing mid-chunk decodes garbage rather
         * than failing. */
        this.writtenBytes += buf.byteLength;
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
                timestamp: Long.fromNumber(timestamp),
                footer: {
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
