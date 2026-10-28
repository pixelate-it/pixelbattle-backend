import {
    link,
    mkdir,
    open,
    opendir,
    rename,
    rm,
    stat,
    truncate,
} from "fs/promises";
import type { FileHandle } from "fs/promises";
import { basename, join } from "path";
import Long from "long";
import type { FastifyBaseLogger } from "fastify";
import { fromLong, SerialQueue, toLong } from "@utils";
import {
    RecordingChunk,
    RecoverChunk,
    type Footer,
    type PixelData,
    type SnapshotPixel,
} from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";
import {
    RollbackRecordingChangedError,
    RollbackRecordingDefectError,
    RollbackUnavailableError,
} from "./errors";
import {
    MAX_CHUNK_SIZE,
    pixelPlacedAt,
    readRecording,
    type RecordingDefect,
} from "./reader";
import { isValidWindow, unpackX, unpackY } from "./coordinates";
import { invalidateReplaySession } from "./replay";
import { omitsPlacement } from "./rollback";

/* molten.ore. 2 -> 3 when the header gained the game parameters, 3 -> 4 when
 * keyframes gained an origin and a sealed recording gained a Footer, 4 -> 5
 * when record.v1's size-on-header was retired and the spec was frozen, 5 -> 6
 * when a pixel started naming a coordinate instead of an offset into the
 * canvas, 6 -> 7 when a resize stopped restating the canvas and became a chunk
 * of its own, 7 -> 8 when the timestamp moved off each payload and onto the
 * chunk that carries it, 8 -> 9 when Keyframe went and a recording became four
 * kinds of chunk: who this file is, where the canvas is, what changed, and
 * that the season is over, 9 -> 10 when the chunk timestamp moved to field 10
 * to leave the payload room to grow into 5-9, and 10 -> 11 when
 * `PixelData.offset` lost its presence bit - with keyframes gone nothing
 * produces an upper bound any more, so unset and zero named the same instant.
 *
 * That last one is why this is load-bearing now rather than a diagnostic.
 * Every earlier break was refused structurally - a pre-v5 file has no sized
 * opening keyframe and stops every reader on its own - but v5 and v6 are
 * structurally identical and differ only in what the numbers inside a
 * `PixelData` mean. Nothing about the bytes gives that away, so a reader that
 * does not check this lays out a whole season wrong and renders it without
 * complaint. `molten`'s ReadHeader refuses a version it does not know, and
 * v10 -> v11 is the same shape of break: an older file's absent offset decodes
 * as a valid 0, so every undated pixel would claim the flush as its own.
 *
 * What a bump costs a season that is running when it deploys: `recover()`
 * refuses the file before it has applied anything - the snapshot beside it is
 * not consulted either - so the boot rolls a fresh recording, the canvas comes
 * up blank, and the old file is left in the directory as an orphan that
 * nothing reads. That is the right answer to a file this build cannot
 * interpret, and the wrong one to learn about after the deploy: convert the
 * running season (or wait for a season boundary) *before* shipping a bump. */
const FORMAT_VERSION = 11;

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
/* 3 -> 4 when `SnapshotPixel.author`/`tag` gained presence and `RecoverPoint`
 * gained `pixel_count`. */
const RECOVER_VERSION = 4;

// Written beside `<name>.mltn`, so which recording a snapshot belongs to is a
// fact about its name rather than a field anyone can get wrong.
const RECOVER_SUFFIX = ".recover";

/* What a rollback renames the file it rewrote to. Dated, because a season can
 * be rolled back more than once and each copy is the evidence for one of
 * them. */
const PRE_ROLLBACK_SUFFIX = ".pre-rollback-";

/* Pixels per contents chunk in a snapshot. A SnapshotPixel runs to ~34 bytes, so
 * this is a small fraction of the 64 MiB every reader here caps a chunk at -
 * the point being that a canvas is split rather than refused, so the ceiling
 * never becomes a bound on how large a canvas may be.
 *
 * It is also the unit the encode yields to the event loop between. The
 * snapshot runs under the canvas lock on the flush path, and its encode used
 * to be one synchronous stretch - ~0.5s at the area cap, every `snapshotMs`,
 * during which no socket or request was served. It was 500,000 then; at this
 * size one slice is a few milliseconds. */
const SNAPSHOT_PIXELS = 25_000;

// Only the "newest recording file" filename shape - epoch-ms timestamp plus the
// extension. Anything else in the recordings directory (stray files, partial
// writes with unexpected names, a leftover record.v1 .pbr) is ignored instead
// of being fed to parseInt.
const RECORDING_FILENAME = /^(\d+)\.mltn$/;

/* `fromLong`/`toLong` come from `@utils` and the offset arithmetic
 * (`pixelPlacedAt`) from `./reader`. This file used to carry its own copy of each
 * - the two `Long` converters byte for byte, and a `placedAtFrom` saying the same thing as `pixelPlacedAt`
 * in different words - so the writer and the reader of one format had two
 * independent statements of how to decode it. The rule this codebase already
 * states about `compact()`'s filter and `planRollback`'s omission ("two
 * spellings of one rule is how they come to disagree") is the same rule. */

/**
 * Milliseconds back from `timestamp` that a pixel was actually placed, for
 * `PixelData.offset`.
 *
 * Zero whenever there is no better answer than the chunk's own timestamp: a
 * time nobody recorded, or a clock that moved backwards between the placement
 * and the flush. That is not a hedge - a delta's timestamp is a real instant,
 * and the pixel was on the canvas by then.
 *
 * The `uint32` ceiling is ~49.7 days, which a delta cannot reach honestly: it
 * spans one flush window, so an offset past it is a clock jump rather than a
 * real gap. Deltas are the only caller - a snapshot carries absolute times
 * (`SnapshotPixel.placed_at`) precisely so it never has to answer this.
 */
const offsetFrom = (timestamp: number, placedAt: number | null): number => {
    if (placedAt === null) return 0;

    const offset = timestamp - placedAt;

    return offset >= 0 && offset <= 0xffffffff ? offset : 0;
};

/**
 * Makes the directory's entries durable - what a `rename` or `link` changed.
 *
 * A file's own `datasync` covers its blocks, not the name it was renamed to.
 * Best-effort: some filesystems refuse an fsync on a directory, and a failure
 * here costs durability across a power loss, never correctness while running.
 */
async function syncDirectory(dir: string) {
    const handle = await open(dir, "r").catch(() => null);
    if (!handle) return;

    try {
        await handle.sync();
    } catch {
        // See above.
    } finally {
        await handle.close().catch(() => {});
    }
}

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
    /**
     * Basename of the file the game's row says it owns, when it names one.
     *
     * Recovered in preference to the newest file in the directory. "Newest"
     * is only the right answer while the directory and the database agree on
     * what has been played: restore or reset the database and leave the
     * recordings behind, and the newest file is some other season's. A legacy
     * file carries no game id for recover() to refuse it on, so a sealed one
     * was replayed as this season's - its artwork on the canvas, and with no
     * handle to write to, every placement refused as GAME_NOT_RUNNING while
     * GET /game said the season was running.
     */
    recording?: string | null;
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

    /* True from the moment a window chunk is attempted until one lands. The
     * canvas has already moved in memory when `writeResize` is called, so a
     * write that fails leaves the file behind it, and a repeat expansion at
     * the same size is a no-op that would never retry. `writeDelta` pays the
     * debt before its own chunk, since a delta names pixels against the
     * window the file last declared. */
    private windowUnwritten = false;

    /**
     * How far the recording currently reaches, as a chunk boundary.
     *
     * Exposed for a rollback, which needs the offset its plan was computed
     * against so that `compact` leaves everything past it alone.
     */
    public get length() {
        return this.writtenBytes;
    }

    /* When the last snapshot was taken, so `snapshotMs` means what it says
     * regardless of how often a flush happens to land. */
    private snapshotAt = 0;

    // The snapshot being written off the lock, if any - see writeSnapshot().
    private snapshotWrite: Promise<void> | null = null;

    /**
     * Whether this file's `Footer` has been written.
     *
     * Not the same question as `file === null`, which is why it has to be its
     * own flag: `finalize()` writes the footer and *then* closes, so a
     * `datasync()` or `close()` that rejects leaves the footer on disk with the
     * handle still open. `finalize()`'s only guard used to be `!this.file`, so
     * the next `GameService.end()` retry - and the tick retries, because the
     * status write never ran - sailed past it and appended a second footer to a
     * file every reader expects to hold exactly one.
     */
    private sealed = false;

    /* Set synchronously on entry to `finalize()`, before the checksum is taken
     * and before the footer's write awaits. `sealed` only turns true once
     * that write has landed, and a placement accepted in between would reach
     * the canvas after the checksum and then have no file to be recorded in. */
    private finalizing = false;

    /**
     * Whether a pixel written to the canvas now can still reach this file.
     *
     * False once the season's footer is on its way in, and for a file
     * `recover()` found already sealed. Read synchronously right before a
     * placement's `setPixel` - the one writer that never takes the canvas lock,
     * so the status flip `GameService.end()` does inside that lock cannot stop
     * it on its own: the flip awaits a database write after the seal.
     */
    public get writable() {
        return this.file !== null && !this.sealed && !this.finalizing;
    }

    /* Backs exclusiveCompaction() - see SerialQueue. */
    private compactionQueue = new SerialQueue();

    /* Makes the archive name in compact() unique even when Date.now() does
     * not change between two compactions - a frozen test clock, or two real
     * ones landing in the same millisecond, which exclusiveCompaction's own
     * serialisation makes more likely, not less: back-to-back compactions
     * now run as fast as the disk allows, with no per-request work between
     * them to spend a millisecond on. link() fails loudly on a name that
     * already exists (see the note on it below), so a repeat stamp cannot
     * silently overwrite an earlier rollback's evidence the way rename()
     * used to - it has to be a name that never repeats instead. */
    private compactionSeq = 0;

    /**
     * Runs `task` - a whole plan-then-compact cycle - serialised against every
     * other one for this recording.
     *
     * `compact()` rewrites the file and moves every byte position after the
     * point it cuts, which is what makes two overlapping compacting rollbacks
     * dangerous in a way `canvas.exclusive()` alone does not catch: that lock
     * only wraps each one's *final* write, not the `until` offset captured -
     * and the plan built against it - long before, over the unlocked read of
     * the whole file. A second rollback's `until` was measured against a
     * layout the first one's `compact()` has since rewritten, so by the time
     * it is used it no longer names any real boundary in the file - it is
     * just a number. Confirmed directly: a placement made by the second
     * rollback's own offender, *after* that rollback's plan was computed, got
     * silently erased from the recording - while the live canvas, untouched by
     * that, went on showing it. That is exactly the "file and canvas disagree
     * and only a restart reveals it" failure `compact()`'s own `until` check
     * exists to prevent, reached from a different direction.
     *
     * Ordinary appends (`writeDelta`, `sync()`) never have this problem -
     * nothing before an append point moves - which is why only the compacting
     * path pays for this and a plain append-only revert does not.
     */
    public exclusiveCompaction<T>(task: () => Promise<T>): Promise<T> {
        return this.compactionQueue.run(task);
    }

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
        await this.sweepStrays();

        const lastFile =
            (await this.findOwnRecording(meta)) ??
            (await this.findLastRecording(EXTENSION));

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
     * Removes what an interrupted snapshot or compaction left behind.
     *
     * Both write to a temporary name and rename it into place, so a process
     * that dies in between leaves the temporary file behind - and nothing ever
     * looks at it again, since each attempt mints its own name. At boot
     * nothing is writing, so anything of that shape is safe to delete: it is a
     * cache that was never finished, or a rewrite that never replaced the
     * original (which is untouched, by design).
     */
    private async sweepStrays() {
        const stray = /^\d+\.mltn\.(recover\.\d+|compacting\.\d+-\d+)$/;

        for await (const entry of await opendir(config.recording.dir)) {
            if (!stray.test(entry.name)) continue;

            this.logger.warn({ file: entry.name }, "recording.stray_removed");
            await rm(join(config.recording.dir, entry.name), { force: true });
        }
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

        const { handle, filename } = await this.createFile();

        this.file = handle;
        this.filename = filename;

        // Per file, not per process - this one starts empty.
        this.totalPixelsPlaced = 0;
        // A fresh file has no footer, whatever the last one ended up with.
        this.sealed = false;
        this.finalizing = false;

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

        this.logger.info(
            { file: filename, game: meta.gameId.toString() },
            "recording.rolled",
        );

        return filename;
    }

    /**
     * Creates the file a new recording is written to, under a name nothing else
     * has.
     *
     * The name is the creation time in milliseconds, which is what
     * `findLastRecording` orders by - so it has to be unique *and* still sort
     * as newest. It used to be opened with `"a"`, which happily adopts a file
     * that is already there: two rolls inside one millisecond (a frozen test
     * clock, or a boot that rejects a file and a season that starts straight
     * after) wrote a second header, with a second game's id, into the first
     * one's recording. `"wx"` refuses an existing name instead, and the loop
     * moves on to the next millisecond, which keeps the ordering honest.
     */
    private async createFile() {
        let stamp = Date.now();

        for (;;) {
            const filename = `${stamp}${EXTENSION}`;
            const filepath = join(config.recording.dir, filename);

            try {
                return { handle: await open(filepath, "wx"), filename };
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;

                stamp++;
            }
        }
    }

    /**
     * The file `meta.recording` names, if it is a recording's name and is
     * still there. Null sends the caller back to the newest file - which is
     * what a season with no name on its row, or one whose file has gone
     * missing, always got.
     */
    private async findOwnRecording(
        meta: RecordingMeta,
    ): Promise<string | null> {
        const name = meta.recording;

        // A name from the database, joined onto a path: only ever a bare
        // recording name, never anything that could point elsewhere.
        if (!name || !RECORDING_FILENAME.test(name)) return null;

        const filepath = join(config.recording.dir, name);

        try {
            await stat(filepath);
            return filepath;
        } catch {
            this.logger.warn(
                { file: name, game: meta.gameId.toString() },
                "recording.owned_file_missing",
            );

            return null;
        }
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
        } catch (err) {
            /* Only "there is no directory" means "there is no recording".
             * Every other failure - permissions, a descriptor limit, an error
             * halfway through the listing - used to read the same way, and the
             * caller's answer to "no recording" is to roll a fresh one: the
             * season's real file became an orphan and the empty one the newest
             * thing in the directory. A boot that cannot tell what is on disk
             * should stop, not guess. */
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;

            throw err;
        }
    }

    /**
     * Streams the file and applies every chunk to the canvas in order.
     *
     * A recording is one header, one opening `Resize`, a `Resize` per change of
     * window, and deltas for everything else - so the log itself has nothing
     * to skip ahead to, and replaying it is the cheapest correct recovery
     * unless a snapshot beside it says where to pick up. Applying as we read
     * also means no accumulator: nothing later in the file can take back what
     * an earlier chunk said, so nothing has to be held in case it does.
     *
     * The recording is authoritative for the window here. A season may have
     * been expanded since it started, so the size in the database is only a
     * starting point; the last `Resize` in the file is the truth.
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

                    /* Every failure is a cache miss, including the ones nobody
                     * thought of: the design is that a snapshot can make a boot
                     * faster and cannot make one fail, so an exception out of
                     * reading one is answered with the full replay below. */
                    const snapshot = await this.applySnapshot(filepath).catch(
                        (err) => {
                            this.logger.warn(
                                { err, file: basename(filepath) },
                                "recording.snapshot_unreadable",
                            );

                            return null;
                        },
                    );

                    if (snapshot) {
                        resumeAt = snapshot.offset;
                        placed = snapshot.placed;
                        sized = true;
                    }

                    break;
                }

                continue;
            }

            /* A first chunk that decodes but is not a `Header`.
             *
             * This used to be a bare `break`, which fell straight through to
             * the replay below with `version` still undefined and the game-id
             * check never reached - so the one file shape this gate exists for
             * was the one shape that walked past it. A season's recording whose
             * opening header was lost, a file hand-repaired from the middle, a
             * writer that emitted its chunks out of order: all of them got
             * replayed against whatever `FORMAT_VERSION` means *today*, and a
             * previous season's file left behind by a database restore
             * resurrected its artwork and its window through `reframe()`.
             *
             * molten's own `format.ReadHeader` refuses such a file. This reader
             * refusing it too is the whole point of the version being
             * load-bearing rather than a diagnostic. */
            this.logger.warn(
                { file: basename(filepath) },
                "recording.recover_missing_header",
            );

            return "rejected";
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
                try {
                    this.canvas.reframe(
                        width ?? 0,
                        height ?? 0,
                        chunk.resize.minX ?? 0,
                        chunk.resize.minY ?? 0,
                    );
                } catch (err) {
                    /* A size with no ceiling of its own, or a corner that
                     * would put some pixel `contains()` still accepts outside
                     * what `pack` can round-trip - `reframe()`'s own guard,
                     * thrown rather than silently laying out a season wrong.
                     * A bit flip or a mismatched restore, never anything the
                     * live game can produce (see `reframe`'s own doc comment)
                     * - so this is refused exactly like an unknown version or
                     * a foreign game id, rather than crashing the boot on
                     * every restart until someone deletes the file by hand. */
                    this.logger.error(
                        { file: basename(filepath), err },
                        "recording.recover_corrupt_window",
                    );

                    return "rejected";
                }

                if (sized) resizes++;
                sized = true;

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
                 * counts back from it to when it was really painted. */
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
            /* No `Resize` ever established a window, so molten's
             * format.ReadHeader refuses this file too, and nothing may be
             * appended to it - roll a fresh recording instead of extending one
             * no renderer will ever read.
             *
             * Unlike the game_id rejection above, this one is decided at the
             * *end* of the replay, so the canvas may already hold whatever
             * deltas the file carried. The fresh recording does not restate
             * them - a recording has no chunk that could, since keyframes went
             * at v9 - so they live in memory until the next snapshot writes
             * them beside the new file. With the version gate in front, a file
             * that reaches this is one that lost everything after its header,
             * so there is nothing of value in the canvas to lose. The log key
             * keeps its old name so an alert written against it still fires. */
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
     * @param at the chunk's own timestamp - a delta's flush - or null when it
     * carried none.
     *
     * A delta's pixels each carry an offset back from that flush, so they end
     * up with their real placement time rather than sharing the flush's. A
     * zero offset is the flush itself, which is a time like any other now that
     * nothing in the format hands down a bound.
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
                pixelPlacedAt(at, pixel),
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

        /* Thrown on failure like any other write here, so `flush()` puts the
         * ids back and the next tick retries both. */
        if (this.windowUnwritten) await this.writeWindow();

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

        /* Copied here, in the same synchronous turn the delta was built in,
         * because this is the one moment the canvas is exactly what the file
         * will say once the delta lands. `setPixel` never takes the lock, so a
         * copy taken after the awaits below picked up placements made during
         * them - inside a snapshot whose offset says they come before it,
         * with no delta past it ever carrying them. A crash before the next
         * flush then restored them unrecorded, for good. */
        const due =
            config.recording.snapshotMs &&
            timestamp - this.snapshotAt >= config.recording.snapshotMs;
        const captured = due
            ? this.captureSnapshot(timestamp, changes.length)
            : null;

        await this.writeChunk(
            RecordingChunk.encode({
                timestamp: Long.fromNumber(timestamp),
                delta: { changes },
            }).finish(),
        );

        this.totalPixelsPlaced += changes.length;

        /* Keyframes used to be the only fsync point, at up to ten minutes
         * apart. Deltas are written once per config.syncTime, so syncing here
         * costs one flush every 15s and bounds crash loss to a single tick.
         *
         * A failure here is not the same as a failure above: writeChunk
         * already resolved, so the delta is physically in the file - write()
         * can succeed and leave data only in the page cache, with fsync the
         * point that discovers it never reached disk (ENOSPC, EIO). Thrown,
         * this would reach flush()'s catch, which puts the ids back for the
         * next tick to retry - and the next successful flush would then
         * write these same pixels into a *second* delta chunk, since the
         * first one it already wrote can't be un-written. Logged and
         * swallowed instead: the trade is a wider-than-15s crash-loss window
         * on this one tick against a recording that never doubles a
         * placement. */
        try {
            await this.file.datasync();
        } catch (err) {
            this.logger.error(
                { err, pixelCount: changes.length },
                "recording.datasync_failed",
            );
        }

        /* After the fsync, so the offset the snapshot names is one the
         * recording is already durable up to - a snapshot pointing past what
         * survived a crash would be discarded on the next boot, which is safe
         * but wastes the thing it exists for. */
        if (captured) this.writeSnapshot(captured);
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
     * The canvas as a snapshot stores it: everything a blank one would not
     * already have. A reader fills a fresh canvas with white, so white pixels
     * nobody has touched are pure padding.
     *
     * Times go in absolutely, so this is **lossless with respect to the
     * canvas**: what the canvas held is what comes back. Nothing to
     * reconstruct, no base to apply them against, and no ~49.7-day ceiling
     * from borrowing an encoding meant for the seconds a delta spans. See
     * SnapshotPixel in recover.proto.
     *
     * Plain values, not `SnapshotPixel`s: this is the part that has to run
     * synchronously under the lock, so the `Long` conversions are left to the
     * encode, which yields between slices.
     */
    private snapshotPixels() {
        const pixels: {
            x: number;
            y: number;
            color: number;
            author: bigint | null;
            tag: bigint | null;
            placedAt: number | null;
        }[] = [];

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
                author: pixel.author,
                tag: pixel.tag,
                placedAt: pixel.placedAt,
            });
        }

        return pixels;
    }

    /** One slice of `snapshotPixels()` as the wire carries it. */
    private static toSnapshotPixels(
        slice: ReturnType<RecordingService["snapshotPixels"]>,
    ): SnapshotPixel[] {
        return slice.map((pixel) => ({
            x: pixel.x,
            y: pixel.y,
            color: pixel.color,
            /* `null`, not `undefined`, is what a protobufjs `optional` field
             * leaves unset - see SnapshotPixel in recover.proto. */
            author: toLong(pixel.author) ?? null,
            tag: toLong(pixel.tag) ?? null,
            // Zero is the canvas' null - see SnapshotPixel in recover.proto.
            placedAt: Long.fromNumber(pixel.placedAt ?? 0),
        }));
    }

    /** Path of the snapshot beside a recording. */
    private recoverPath(filepath: string) {
        return filepath + RECOVER_SUFFIX;
    }

    /**
     * The canvas as it will stand once the delta being written lands, or null
     * when no snapshot can be taken now. `pending` is how many placements that
     * delta adds to the running total.
     */
    private captureSnapshot(timestamp: number, pending: number) {
        if (!this.filename || !config.recording.snapshotMs) return null;

        /* One at a time. A write still in flight when the next one falls due
         * - a slow disk - leaves `snapshotAt` alone, so the next flush tries
         * again. */
        if (this.snapshotWrite) return null;

        return {
            filename: this.filename,
            placed: this.totalPixelsPlaced + pending,
            timestamp,
            // Under the caller's lock; see writeSnapshot().
            pixels: this.snapshotPixels(),
            window: {
                width: this.canvas.width,
                height: this.canvas.height,
                minX: this.canvas.minX,
                minY: this.canvas.minY,
            },
        };
    }

    /**
     * Writes the canvas beside the recording, so the next boot replays only
     * what came after it.
     *
     * Called from the flush path once `snapshotMs` has elapsed, with what
     * `captureSnapshot` copied off the canvas synchronously, under the
     * caller's `exclusive()` hold and before the delta's own awaits - because
     * a canvas half-written into a snapshot is a canvas that recovers wrong -
     * and the offset the delta it was taken with ends at. The encode and the
     * write, which are the slow parts, happen after.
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
    private writeSnapshot(
        captured: NonNullable<ReturnType<RecordingService["captureSnapshot"]>>,
    ) {
        const { placed, timestamp, pixels, window } = captured;

        /* The file was rolled, compacted or sealed under the delta's awaits -
         * or another snapshot got going. Either way this one describes a
         * moment nothing can use any more. */
        if (this.filename !== captured.filename || this.snapshotWrite) return;

        const path = join(config.recording.dir, this.filename);
        /* Exactly where the delta the copy was taken with ends: writeChunk is
         * the only thing that advances this, and the caller still holds the
         * lock every other writer takes. */
        const offset = this.writtenBytes;

        this.snapshotAt = timestamp;

        /* Not awaited. Everything it needs from the canvas is copied above;
         * the encode, the write and the two fsyncs are the slow part, and they
         * used to run inside the caller's `exclusive()` hold - every
         * `snapshotMs`, the next flush, the mode sweeps, a season's end or
         * start and a rollback all queued behind a datasync of up to 64 MiB.
         * What does touch the snapshot file - `compact`, `close` and so
         * `roll` - waits for it first (`settleSnapshot`). */
        this.snapshotWrite = this.persistSnapshot(
            path,
            offset,
            placed,
            timestamp,
            pixels,
            window,
        ).finally(() => {
            this.snapshotWrite = null;
        });
    }

    /**
     * Waits for a snapshot write in flight. Before anything that replaces,
     * deletes or stops describing the file it is written beside - a rename
     * landing after `compact` deleted the snapshot would put back one naming
     * the old file's offsets. Public for the tests, which read the file.
     */
    public async settleSnapshot() {
        await this.snapshotWrite;
    }

    /** The slow half of `writeSnapshot`, off the canvas lock. Never rejects. */
    private async persistSnapshot(
        path: string,
        offset: number,
        placed: number,
        timestamp: number,
        pixels: ReturnType<RecordingService["snapshotPixels"]>,
        window: { width: number; height: number; minX: number; minY: number },
    ) {
        const temporary = `${this.recoverPath(path)}.${timestamp}`;

        try {
            const chunks: Uint8Array[] = [
                RecoverChunk.encode({
                    point: {
                        version: RECOVER_VERSION,
                        timestamp: Long.fromNumber(timestamp),
                        byteOffset: Long.fromNumber(offset),
                        totalPixelsPlaced: Long.fromNumber(placed),
                        pixelCount: Long.fromNumber(pixels.length),
                    },
                }).finish(),
                RecoverChunk.encode({ resize: window }).finish(),
            ];

            /* readSnapshot refuses a `.mltn.recover` over MAX_CHUNK_SIZE
             * outright, without decoding it, as its own doubt-costs-nothing
             * rule - but each sub-chunk here is kept under that ceiling
             * individually (see the split below), so a canvas dense enough
             * pushes the *summed* file past it while every piece still
             * passes. Caught here rather than left to be silently discarded
             * on the next boot with nothing pointing at why the cache never
             * helps.
             *
             * Summed as the chunks are built, and the loop stops at the
             * ceiling. This check used to run last, after every slice had been
             * encoded *and* every one of them copied into its own framed
             * buffer - so a near-cap canvas paid tens of megabytes of encode and
             * copy, every `snapshotMs`, for a file this then threw away. All of
             * it synchronous, and all of it under the caller's `exclusive()`
             * hold, which on Bun's single thread is the whole event loop: not
             * just other canvas work but every HTTP request and every socket
             * message waited on a cache write that was already doomed. */
            let totalSize = chunks.reduce(
                (sum, chunk) => sum + 4 + chunk.byteLength,
                0,
            );

            /* Split rather than refused: one chunk is capped at 64 MiB by
             * every reader here, and a keyframe carries contents only, so
             * applying several in a row is exactly applying one. */
            for (let at = 0; at < pixels.length; at += SNAPSHOT_PIXELS) {
                /* Back to the event loop between slices - see SNAPSHOT_PIXELS.
                 * Everything read off the canvas was copied above, so a
                 * placement landing in the gap changes the canvas, not this. */
                if (at) await Bun.sleep(0);

                const encoded = RecoverChunk.encode({
                    contents: {
                        pixels: RecordingService.toSnapshotPixels(
                            pixels.slice(at, at + SNAPSHOT_PIXELS),
                        ),
                    },
                }).finish();

                chunks.push(encoded);
                totalSize += 4 + encoded.byteLength;

                if (totalSize > MAX_CHUNK_SIZE) {
                    this.logger.warn(
                        {
                            file: this.filename,
                            pixels: pixels.length,
                            /* What it had reached when it gave up, not what the
                             * whole snapshot would have been - the point is to
                             * stop rather than to find out. */
                            totalSize,
                            limit: MAX_CHUNK_SIZE,
                        },
                        "recording.snapshot_too_large",
                    );
                    return;
                }
            }

            /* Framed straight into one buffer of the size already summed above,
             * rather than a framed copy of every chunk and then a concat of
             * those - two full copies of up to 64 MiB per snapshot. */
            const framed = Buffer.allocUnsafe(totalSize);
            let position = 0;
            for (const chunk of chunks) {
                framed.writeUInt32BE(chunk.byteLength, position);
                framed.set(chunk, position + 4);
                position += 4 + chunk.byteLength;
            }

            /* Durable before it is visible, and the rename durable after.
             * Without the first, a power loss could leave the rename journaled
             * and the blocks not: a cut file under the real name. Without the
             * second, the old snapshot can come back - harmless, since its
             * offset is still a boundary of the same recording. A process
             * crash needs neither; a rename is atomic to the kernel. */
            const handle = await open(temporary, "w");
            try {
                await handle.writeFile(framed);
                await handle.datasync();
            } finally {
                await handle.close();
            }

            await rename(temporary, this.recoverPath(path));
            await syncDirectory(config.recording.dir);

            this.logger.debug(
                { file: this.filename, offset, pixels: pixels.length },
                "recording.snapshot_written",
            );
        } catch (err) {
            this.logger.warn(
                { err, file: this.filename },
                "recording.snapshot_failed",
            );

            // Whatever got as far as being written is of no use to anyone.
            await rm(temporary, { force: true }).catch(() => {});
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
            const file = Bun.file(this.recoverPath(filepath));

            /* This is a cache - "any doubt costs a full replay" is the whole
             * design - so a `.mltn.recover` far past anything a real snapshot
             * ever produces (corruption, a stale/mismatched file left by a
             * bad restore) is exactly the kind of doubt that means "skip it",
             * not "read it all into memory first and find out." Same ceiling
             * the recording itself refuses a single chunk past. */
            if (file.size > MAX_CHUNK_SIZE) {
                this.logger.warn(
                    {
                        file: this.filename,
                        size: file.size,
                        limit: MAX_CHUNK_SIZE,
                    },
                    "recording.snapshot_discarded_oversize",
                );
                return null;
            }

            bytes = await file.bytes().then(Buffer.from);
        } catch {
            // No snapshot, which is the ordinary state of a fresh recording.
            return null;
        }

        const pixels: SnapshotPixel[] = [];
        let point: {
            offset: number;
            placed: number;
            at: number;
            count: number;
        } | null = null;
        let window: {
            width: number;
            height: number;
            minX: number;
            minY: number;
        } | null = null;

        let at = 0;

        /* Any chunk that does not parse makes the whole file a miss. This used
         * to stop reading there and keep what came before - and since the
         * point and the window come first, a snapshot cut inside its contents
         * was accepted with whatever pixels preceded the cut, and the canvas
         * came up missing the rest. See `pixel_count` in recover.proto. */
        while (at < bytes.length) {
            if (at + 4 > bytes.length) return null;

            const length = bytes.readUInt32BE(at);
            at += 4;

            if (
                !length ||
                length > MAX_CHUNK_SIZE ||
                at + length > bytes.length
            )
                return null;

            let chunk;
            try {
                chunk = RecoverChunk.decode(bytes.subarray(at, at + length));
            } catch {
                return null;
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
                    count: Number(chunk.point.pixelCount ?? 0),
                };
            }

            if (chunk.resize)
                window = {
                    width: chunk.resize.width ?? 0,
                    height: chunk.resize.height ?? 0,
                    minX: chunk.resize.minX ?? 0,
                    minY: chunk.resize.minY ?? 0,
                };

            /* A loop, not `push(...pixels)`: a chunk carries up to
             * `SNAPSHOT_PIXELS` of them, and spreading that many arguments
             * works only until the engine's argument limit - measured on Bun
             * 1.4.2 it throws somewhere between 600,000 and 700,000, against a
             * chunk of 500,000. The `RangeError` is not one of the failures
             * this reader turns into "no snapshot", so it took the boot down
             * with it. */
            if (chunk.contents)
                for (const pixel of chunk.contents.pixels ?? [])
                    pixels.push(pixel);
        }

        if (
            !point ||
            !window ||
            pixels.length !== point.count ||
            /* A corner this far out would put some pixel `contains()` still
             * accepts outside what `pack` can round-trip - the same failure
             * `reframe()` refuses immediately rather than have `restore()`
             * throw on it later, applied here before the window ever reaches
             * `canvas.reset()`. */
            !isValidWindow(
                window.width,
                window.height,
                window.minX,
                window.minY,
            )
        )
            return null;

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

        const { window, pixels, offset, placed } = snapshot;

        this.canvas.reset(window.width, window.height, {
            x: window.minX,
            y: window.minY,
        });

        /* Straight back onto the canvas, with no base and no arithmetic: a
         * snapshot stores times absolutely, so what it holds is what the canvas
         * held. This used to go through `applyPixels` against the snapshot's
         * timestamp, which moved every placement by the cache's own age. */
        for (const pixel of pixels) {
            if (!this.canvas.contains(pixel.x ?? 0, pixel.y ?? 0)) continue;

            const at = Number(pixel.placedAt ?? 0);

            this.canvas.restore(
                {
                    x: pixel.x ?? 0,
                    y: pixel.y ?? 0,
                    color: pixel.color ?? 0xffffff,
                    author: fromLong(pixel.author),
                    tag: fromLong(pixel.tag),
                },
                at || null,
            );
        }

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
        /* Thrown, not logged and skipped like a delta: the canvas has already
         * moved in memory, and a resize with no chunk is undone at the next
         * boot - the replay rebuilds the old window and `attach()` follows it.
         * `resizeCanvas` reports a rejection here as the write failure it is,
         * rather than answering an expansion with success. */
        if (!this.file) {
            this.logger.error({}, "recording.write_skipped_no_file_handle");
            throw new Error(
                "recording has no file handle to write a resize to",
            );
        }

        this.windowUnwritten = true;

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

        this.windowUnwritten = false;

        /* Logged and swallowed, like the delta's: the chunk is already written
         * and cannot be taken back, and the canvas has already been resized
         * in memory by the time this runs. Thrown, it left `resizeCanvas`
         * half-done - the heat map, the modes and the game's own document
         * all still describing the old window - for a failure whose only
         * real cost is a wider crash-loss window on this one chunk. */
        try {
            await this.file.datasync();
        } catch (err) {
            this.logger.error({ err }, "recording.datasync_failed");
        }
    }

    /**
     * Rewrites the recording without one author's placements, and keeps the
     * original beside it.
     *
     * The only thing in this codebase that edits a recording rather than
     * appending to it, and it exists because a rollback that only appends is
     * not really a rollback. A revert used to write *new* deltas putting the
     * old art back, which leaves the vandalism in the file forever - so every
     * reader that derives anything from the log went on counting it. The heat
     * map stayed lit exactly where the canvas had been cleared, and the season
     * aggregation went on crediting a banned bot with its placements, its
     * tag's share of the canvas, and whatever achievements they earned. There
     * is nothing an append could have said to stop that: a recording is a log,
     * and a log has no way to take something back.
     *
     * What this costs is the archive's other job. The season's timelapse and
     * the history scrubber replay this file, so once a rollback has run they
     * no longer show that the artwork was ever there. That is the deliberate
     * trade, and it is why the file this replaces is kept as
     * `<recording>.pre-rollback-<timestamp>-<seq>` rather than deleted - the
     * record of what happened survives, it simply stops being the one
     * everything downstream reads. The trailing `<seq>` is `compactionSeq`
     * (see its own doc comment): what makes the name unique even when
     * `<timestamp>` does not change between two compactions.
     *
     * Only chunks below `until` are filtered. That offset is where the plan
     * this serves was computed against, so anything past it is a placement the
     * plan never saw and the live canvas still shows - filtering it would put
     * the file and the canvas into disagreement that only a restart reveals.
     *
     * One pass over the file into a temporary one, then a swap. Placements are
     * not held up for it - `setPixel` never takes the canvas lock - but the
     * caller is holding the canvas' queue throughout, so a flush waits for the
     * rewrite and a long one is a late flush rather than a stalled game.
     * Everything past `until` is copied through as it is, so nothing has to be
     * read a second time.
     *
     * Throws rather than half-applying. Every failure path leaves the original
     * file in place and untouched, which is what makes it safe to call before
     * the canvas has been written to.
     *
     * `filename` is the file the caller's plan - and the `since`/`until` it
     * carries - was actually computed against, not a hint. A rollback's plan
     * comes from an unlocked replay that can run for seconds, and nothing
     * stops a season from ending and a new one starting in that window: `roll()`
     * reuses this same instance, mutating `this.filename` in place rather than
     * handing back a new one, so a caller holding onto `this` from before the
     * rollover would otherwise have it rewrite the *new* season's recording
     * using offsets that only ever meant something for the old one. Checked
     * here, not left to the caller, so every caller is protected and not just
     * the one that happened to remember to.
     *
     * `reaches` is the plan's own (`RollbackPlan.reaches`): the coordinates
     * where the plan fell back past every placement of the offender's, so the
     * file has to lose their earlier work there too, not only what falls in
     * the window. */
    public async compact(
        offender: bigint,
        since: number,
        until: number,
        filename: string,
        reaches: ReadonlySet<number>,
    ): Promise<{ removed: number }> {
        if (!this.filename) throw new RollbackUnavailableError();
        if (this.filename !== filename)
            throw new RollbackRecordingChangedError();

        // Its rename must not land after the delete below.
        await this.settleSnapshot();

        const filepath = join(config.recording.dir, this.filename);
        const stamp = Date.now();
        // Unique regardless of whether `stamp` repeats - see compactionSeq's
        // own doc comment.
        const unique = `${stamp}-${++this.compactionSeq}`;
        const temporary = `${filepath}.compacting.${unique}`;

        const handle = await open(temporary, "w");
        const omits = omitsPlacement(offender, since, reaches);

        let removed = 0;
        let placed = 0;
        let written = 0;

        const frame = async (body: Uint8Array) => {
            const buf = Buffer.allocUnsafe(4 + body.byteLength);

            buf.writeUInt32BE(body.byteLength);
            buf.set(body, 4);

            await handle.write(buf);
            written += buf.byteLength;
        };

        try {
            for await (const entry of readRecording(filepath, {
                /* Unlike readChunks()'s own onDefect (a normal boot replay,
                 * where "the file simply ends here" is an ordinary outcome),
                 * a defect here means this rewrite is about to silently drop
                 * everything past it from the season's own archive - so this
                 * one throws instead of just logging. The outer catch below
                 * cleans up `temporary` and leaves `filepath` untouched. */
                onDefect: (defect, detail) => {
                    throw new RollbackRecordingDefectError(defect, detail);
                },
            })) {
                const { chunk, offset, body } = entry;

                /* Past where the plan looked. Copied through untouched - see
                 * the note on `until` above. */
                if (offset >= until || !chunk.delta) {
                    if (chunk.delta) placed += chunk.delta.changes?.length ?? 0;

                    await frame(body);
                    continue;
                }

                const changes = chunk.delta.changes ?? [];
                const at = fromLong(chunk.timestamp);
                const stampedAt = at === null ? null : Number(at);

                const kept = changes.filter((pixel) => {
                    const author = fromLong(pixel.author);
                    if (author !== offender) return true;

                    /* The same predicate `planRollback` omitted them by, and
                     * it has to stay the same one: the plan decided what the
                     * canvas should look like, and this decides what the file
                     * says about it. Two spellings of one rule is how they
                     * come to disagree. */
                    return !omits(
                        author,
                        pixel.x ?? 0,
                        pixel.y ?? 0,
                        pixelPlacedAt(stampedAt, pixel),
                    );
                });

                removed += changes.length - kept.length;
                placed += kept.length;

                /* A delta that held nothing but the offender's work is dropped
                 * rather than written empty: `writeDelta` never produces one,
                 * so a reader has never had to expect one. */
                if (!kept.length) continue;

                await frame(
                    kept.length === changes.length
                        ? body
                        : RecordingChunk.encode({
                              timestamp: chunk.timestamp,
                              delta: { changes: kept },
                          }).finish(),
                );
            }

            /* Nothing left to append: the loop above already read the file
             * from byte 0 to whatever its end was the moment `compact()`
             * started, which already covers everything from `until` onward -
             * that is exactly what the `offset >= until` branch above copies
             * through untouched. A second pass reading from `until` again
             * would restream that same tail and duplicate it in the output;
             * nothing can have been appended *during* this loop's own run
             * either, since `sync()` takes the same lock the caller is
             * already holding here (see `revert.ts`). */

            /* Before the swap, not after: a rename is atomic, and the point of
             * that is nothing observing a file whose contents are not on the
             * disk yet. */
            await handle.datasync();
        } catch (err) {
            /* Nothing past this point has run: `filepath` is untouched and
             * `temporary` is the only trace of the attempt. Left behind, it
             * would never be revisited by anything - each retry mints its own
             * unique name (see `compactionSeq`) rather than reusing a stale
             * one, so a disk error here would otherwise leak one orphaned
             * `.compacting.*` file into `config.recording.dir` per failed
             * attempt. */
            await handle.close().catch(() => {});
            await rm(temporary, { force: true }).catch(() => {});
            throw err;
        }

        await handle.close();

        /* The snapshot describes byte offsets in the file that is about to be
         * replaced, and it goes *first*.
         *
         * It used to be deleted after the swap, which left a window - a crash
         * between the rename and the delete - where the new file sat beside a
         * snapshot naming offsets that only ever meant something in the old
         * one. `isChunkBoundary` would probe the new file at the old offset,
         * and an offset that happens to land on a boundary there passes:
         * restoring a canvas from before the rollback and replaying only what
         * came after it. Deleted rather than rewritten, because a cache is
         * allowed to simply not be there - so deleting it too early costs
         * nothing if the swap then fails, and deleting it too late can cost a
         * rolled-back canvas.
         *
         * So a delete that fails stops the compaction, the same as a failed
         * link or rename below. `force` already answers a missing file, so
         * what is left is a snapshot still sitting there - and swapping the
         * file in beside it is the very window this ordering exists to
         * close. */
        try {
            await rm(this.recoverPath(filepath), { force: true });
        } catch (err) {
            await rm(temporary, { force: true }).catch(() => {});
            throw err;
        }

        /* A hard link, not a rename, for the archive copy: it adds a second
         * name for the same content without ever touching `filepath` itself,
         * so a concurrent reader elsewhere - a mode being switched off, a
         * history scrub, anything that opens this file without going through
         * `exclusiveCompaction` because it never compacts - can never observe
         * `filepath` missing. Only the swap below has to be atomic, and a
         * `rename` that overwrites an existing destination is exactly that on
         * POSIX: nothing observes a path that briefly does not exist, only
         * ever the complete original or the complete rewrite. Two renames
         * here (old away, then new in) would have left precisely that gap -
         * measured, not hypothetical: it is the window `readRecording`'s
         * `createReadStream` turns into a bare ENOENT if another caller's
         * unrelated revert opens this same path inside it. */
        const archivePath = `${filepath}${PRE_ROLLBACK_SUFFIX}${unique}`;

        try {
            await link(filepath, archivePath);
        } catch (err) {
            /* Nothing has touched `filepath` yet, same as the write loop's own
             * catch above - only `temporary` exists and would otherwise leak
             * into `config.recording.dir` with nothing left to revisit it. */
            await rm(temporary, { force: true }).catch(() => {});
            throw err;
        }

        try {
            await rename(temporary, filepath);
        } catch (err) {
            /* The link above never touched `filepath`, so the original is
             * still exactly what it was - the swap itself is what failed.
             * Left alone, this stray archive link (a second name for content
             * that was never actually superseded) and the fully-written
             * temporary file would sit in `config.recording.dir` forever:
             * nothing else ever revisits either name. Cleaned up best-effort
             * so the "throws rather than half-applying" guarantee above holds
             * for disk state too, not just for `filepath` and the canvas. */
            await Promise.all([
                rm(archivePath, { force: true }).catch(() => {}),
                rm(temporary, { force: true }).catch(() => {}),
            ]);
            throw err;
        }

        /* The rewrite was datasync'd before the swap, but the swap itself is a
         * directory entry. Until the directory reaches the disk, a power loss
         * can bring the pre-rollback file back under the live name - the
         * offender's placements with it, after the moderator was told they
         * were gone. */
        await syncDirectory(config.recording.dir);

        /* Right after the swap, not after this whole method returns: every
         * step still left below (dropping the stale snapshot, closing and
         * reopening the write handle) is its own await, and a ReplaySession
         * mid-seek in that window would otherwise open `filepath` fresh by
         * name - see readRecording - and read the just-renamed-in compacted
         * file at a byte offset that only ever meant something in the file
         * it replaced. Invalidating here, in the same synchronous turn as
         * the rename, closes that window instead of leaving it to whatever
         * the caller happens to do once this promise settles. */
        invalidateReplaySession(this.filename);

        /* Reopened because the handle still points at the file that was
         * renamed away - an append through it would land in the archive copy
         * and be invisible to every reader of the recording. */
        await this.file?.close().catch(() => {});
        this.file = null;

        try {
            this.file = await open(filepath, "a");
        } catch (err) {
            /* Everything above this line already committed - the file was
             * rewritten and swapped in, and the canvas write this serves is
             * about to run against a result that is genuinely correct, so
             * this does not throw and undo any of it. Left null rather than
             * on the stale, already-closed handle: `writeChunk()`'s own
             * `!this.file` guard already treats a missing handle as a
             * logged, safe no-op, where a dangling closed one would instead
             * throw EBADF uncaught on every flush until the next restart. */
            this.logger.error(
                { file: this.filename, err },
                "recording.reopen_after_compact_failed",
            );
        }

        this.writtenBytes = written;
        this.totalPixelsPlaced = placed;
        this.snapshotAt = stamp;

        this.logger.warn(
            {
                file: this.filename,
                removed,
                archived: basename(archivePath),
                bytes: written,
            },
            "recording.compacted",
        );

        return { removed };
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

        try {
            /* At an explicit position, `writtenBytes`, and not wherever the
             * handle thinks it is. Cutting a torn write back with `truncate`
             * moves the end of the file but not the handle's own offset, and
             * Bun's append handle does not lean on `O_APPEND` to make up the
             * difference: the next write landed past the cut, leaving a hole of
             * zeros - a length prefix of 0, which every reader treats as
             * corruption - in front of the retried chunk. `writtenBytes` is
             * exactly where the file ends, which is the one place a chunk is
             * allowed to go. */
            const { bytesWritten } = await this.file.write(
                buf,
                0,
                buf.byteLength,
                this.writtenBytes,
            );

            /* `write` is allowed to take less than it was given, and a full
             * disk is exactly when it does. Treated as the failure it is,
             * because a chunk that is short on disk is a length prefix promising
             * bytes that are not there. */
            if (bytesWritten !== buf.byteLength)
                throw new Error(
                    `short write: ${bytesWritten} of ${buf.byteLength} bytes`,
                );
        } catch (err) {
            await this.discardPartialWrite();
            throw err;
        }

        /* Counted here and nowhere else: a snapshot names a byte offset, and
         * it has to be a chunk boundary. The framing is self-delimiting
         * forwards only, so an offset landing mid-chunk decodes garbage rather
         * than failing. */
        this.writtenBytes += buf.byteLength;
    }

    /**
     * Cuts the file back to the last chunk that was written whole.
     *
     * A write that fails - or comes up short - can still have put some of its
     * bytes on disk. The caller's answer to the failure is to try again on the
     * next tick, and the retry appends: behind those bytes, which no reader can
     * step over. The framing is self-delimiting forwards only, so a torn chunk
     * is a wall, and `init()` cuts a file back to wherever the replay stopped -
     * so one full disk cost the whole season *after* the tear, at the next
     * boot, with everything in between looking fine.
     *
     * `writtenBytes` is exact - it is how a snapshot names a chunk boundary -
     * so it is also where the file has to end. If even this fails there is no
     * safe place to append to any more, and the handle is dropped: writes then
     * refuse loudly (`chunk_dropped_no_file_handle`) instead of burying the
     * tail.
     */
    private async discardPartialWrite() {
        try {
            await this.file?.truncate(this.writtenBytes);
        } catch (err) {
            this.logger.error(
                { err, file: this.filename, keep: this.writtenBytes },
                "recording.truncate_after_failed_write_failed",
            );

            await this.file?.close().catch(() => {});
            this.file = null;
        }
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
        await this.settleSnapshot();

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

        /* A footer already went in, and only `close()` afterwards failed. The
         * recording is sealed whatever state the handle is in; writing a second
         * footer would not fix the handle and would leave the file in a shape no
         * reader has a rule for. Retry the close, nothing else. */
        if (this.sealed) {
            await this.close();
            return;
        }

        // Before the checksum - see `writable`.
        this.finalizing = true;

        try {
            /* The caller's flush cleared `changes` before its write awaited,
             * and `writable` was still true throughout it - so a placement
             * accepted meanwhile is on the canvas and in no delta. Flushed
             * again here, now that nothing new can be accepted, or the
             * checksum would cover a pixel the file never records. The caller
             * holds the canvas lock, which is what `flush()` assumes.
             *
             * A resize whose chunk failed is owed too: only `writeDelta` pays
             * that debt, and a season ending with nothing left to flush would
             * seal a file whose last window is the one before it. */
            await this.canvas.flush();
            if (this.windowUnwritten) await this.writeWindow();
        } catch (err) {
            this.finalizing = false;
            throw err;
        }

        const timestamp = Date.now();
        const checksum = this.canvas.checksum();

        try {
            await this.writeChunk(
                RecordingChunk.encode({
                    timestamp: Long.fromNumber(timestamp),
                    footer: {
                        totalPixelsPlaced: Long.fromNumber(
                            this.totalPixelsPlaced,
                        ),
                        /* Unsigned: xxHash64 fills all 64 bits, and a signed
                         * Long would round-trip half of them as a negative. */
                        canvasChecksum: Long.fromBigInt(checksum, true),
                    },
                }).finish(),
            );
        } catch (err) {
            /* No footer went in, so the season is still running as far as
             * anyone can tell - `end()` leaves the status alone and the tick
             * retries. Placements have to be accepted again meanwhile. */
            this.finalizing = false;
            throw err;
        }

        /* Immediately, and before the close that can fail: from here on the file
         * holds a footer, and that is true whether or not the rest of this
         * method gets to finish. */
        this.sealed = true;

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
