import { copyFile, mkdir, open, opendir, stat, truncate } from "fs/promises";
import { createReadStream } from "fs";
import type { FileHandle } from "fs/promises";
import { basename, join } from "path";
import Long from "long";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk, type PixelData } from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";

/* molten.ore. Bumped from 2 when the header gained the game parameters. */
const FORMAT_VERSION = 3;

const LEGACY_EXTENSION = ".pbr";
const EXTENSION = ".mltn";

/* Matches molten's own reader (internal/format/reader.go). A length outside
 * this range means the file is corrupt, not that the chunk is large. */
const MAX_CHUNK_SIZE = 64 << 20;

/* Recovery reads the whole delta log now that periodic keyframes are gone, so
 * it streams in blocks instead of issuing two syscalls per chunk. */
const READ_BLOCK_SIZE = 1 << 20;

// Only the "newest recording file" filename shape - epoch-ms timestamp plus
// either the current or legacy extension. Anything else in the recordings
// directory (stray files, partial writes with unexpected names) is ignored
// instead of being fed to parseInt.
const RECORDING_FILENAME = /^(\d+)(\.mltn|\.pbr)$/;

const toLong = (value: bigint | null | undefined): Long | undefined =>
    value != null ? Long.fromBigInt(value) : undefined;

const fromLong = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return BigInt(value);
    return value.toBigInt();
};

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

        let lastFile = await this.findLastRecording(EXTENSION);

        if (!lastFile) {
            const legacyFile = await this.findLastRecording(LEGACY_EXTENSION);

            /* record.v1 (.pbr) is deprecated in favour of molten.ore
             * (.mltn), but the two are wire-compatible for header/
             * keyframe/delta, so an in-progress recording is carried
             * over by copying it byte-for-byte under the new extension
             * instead of losing the currently-airing season's history */
            if (legacyFile) lastFile = await this.migrateLegacyFile(legacyFile);
        }

        if (lastFile && (await this.recover(lastFile, meta))) {
            /* Anything past the last chunk that parsed is unreachable to every
             * reader, us and molten alike - and appending after it would bury
             * this session's deltas behind the same wall. Cut it off first. */
            await this.truncateTail(lastFile);

            this.file = await open(lastFile, "a");
            this.filename = basename(lastFile);

            return;
        }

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

    private async migrateLegacyFile(legacyPath: string): Promise<string> {
        const newPath = join(
            config.recording.dir,
            basename(legacyPath, LEGACY_EXTENSION) + EXTENSION,
        );

        await copyFile(legacyPath, newPath);

        return newPath;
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
    private async recover(filepath: string, meta: RecordingMeta) {
        let version: number | undefined;
        let name: string | undefined;
        let sized = false;
        let deltas = 0;
        let resizes = 0;

        this.recoveredBytes = 0;

        for await (const chunk of this.readChunks(filepath)) {
            if (chunk.header) {
                const { width, height } = chunk.header;

                version = chunk.header.version ?? undefined;
                name = chunk.header.name ?? undefined;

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

                    return false;
                }

                /* record.v1 (.pbr) put the canvas size on the header, and
                 * those files are still around after the .mltn migration.
                 * molten's format.InitialSize prefers the header for exactly
                 * this reason - match it, or a legacy recording recovers
                 * nothing. */
                if (width != null && height != null) {
                    this.canvas.reset(width, height);
                    sized = true;
                }

                continue;
            }

            if (chunk.keyframe) {
                const { width, height, pixels } = chunk.keyframe;

                if (width != null && height != null) {
                    /* Matches molten's State.Resize: a sized keyframe starts
                     * from a blank canvas and carries everything that should
                     * survive, so it is safe (and required) to wipe first. */
                    this.canvas.reset(width, height);

                    if (sized) resizes++;
                    sized = true;
                }

                this.applyPixels(pixels);
                continue;
            }

            if (chunk.delta) {
                this.applyPixels(chunk.delta.changes);
                deltas++;
            }
        }

        if (!sized) {
            /* molten's format.ReadHeader refuses such a file too, so there is
             * nothing to carry on from - start a fresh recording rather than
             * appending to one no renderer will ever read. */
            this.logger.error(
                { file: basename(filepath) },
                "recording.recover_missing_initial_keyframe",
            );

            return false;
        }

        this.logger.info(
            {
                file: basename(filepath),
                version,
                name,
                deltas,
                resizes,
                width: this.canvas.width,
                height: this.canvas.height,
            },
            "recording.recovered",
        );

        return true;
    }

    private applyPixels(pixels: PixelData[] | null | undefined) {
        for (const pixel of pixels ?? []) {
            /* Unreachable at runtime - non-optional proto3 scalars decode to 0,
             * never null - but the generated $Properties types both as
             * optional, so this is the narrowing that keeps them numbers. */
            if (pixel.id == null || pixel.color == null) continue;

            const meta = this.canvas.getPixel(pixel.id);
            // Out of bounds for the size the recording itself declared.
            if (!meta) continue;

            this.canvas.setColor(pixel.id, pixel.color);
            meta.author = fromLong(pixel.author);
            meta.tag = fromLong(pixel.tag);
        }
    }

    /**
     * Yields decoded chunks from a length-prefixed recording, stopping at the
     * first truncated or corrupt one so a partially-written tail costs at most
     * the last chunk rather than the whole file.
     */
    private async *readChunks(filepath: string) {
        const stream = createReadStream(filepath, {
            highWaterMark: READ_BLOCK_SIZE,
        });

        // Bytes read but not yet consumed by a complete chunk.
        let buffered: Buffer = Buffer.alloc(0);

        this.recoveredBytes = 0;

        try {
            for await (const block of stream) {
                buffered = buffered.length
                    ? Buffer.concat([buffered, block as Buffer])
                    : Buffer.from(block as Buffer);

                let offset = 0;

                while (buffered.length - offset >= 4) {
                    const length = buffered.readUInt32BE(offset);

                    if (length === 0 || length > MAX_CHUNK_SIZE) {
                        this.logger.warn(
                            { file: filepath, length },
                            "recording.corrupt_chunk_length",
                        );
                        return;
                    }

                    if (buffered.length - offset - 4 < length) break;

                    const body = buffered.subarray(
                        offset + 4,
                        offset + 4 + length,
                    );

                    let chunk: RecordingChunk;
                    try {
                        chunk = RecordingChunk.decode(body);
                    } catch (err) {
                        this.logger.warn(
                            { file: filepath, err },
                            "recording.corrupt_chunk",
                        );
                        return;
                    }

                    offset += 4 + length;
                    this.recoveredBytes += 4 + length;

                    yield chunk;
                }

                buffered = buffered.subarray(offset);
            }

            if (buffered.length) {
                this.logger.warn(
                    { file: filepath, trailing: buffered.length },
                    "recording.truncated_tail",
                );
            }
        } finally {
            stream.destroy();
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

        const changes = Array.from(changedPixelIds).map((id) => {
            const pixel = this.canvas.getPixel(id)!;
            return {
                id,
                color: this.canvas.getColor(id),
                author: toLong(pixel.author),
                tag: toLong(pixel.tag),
            };
        });

        await this.writeChunk(
            RecordingChunk.encode({
                delta: {
                    timestamp: Long.fromNumber(Date.now()),
                    changes,
                },
            }).finish(),
        );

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
     * flushed under the old width.
     */
    public async writeResize() {
        await this.writeKeyframe();
    }

    /**
     * Pixels worth recording: everything a blank canvas would not already
     * have. molten fills a resized canvas with white, so white pixels nobody
     * has touched are pure padding.
     */
    private sparsePixels() {
        const pixels: PixelData[] = [];

        for (const [id, pixel] of this.canvas.pixels) {
            const color = this.canvas.getColor(id);

            if (
                pixel.author === null &&
                pixel.tag === null &&
                color === 0xffffff
            )
                continue;

            pixels.push({
                id,
                color,
                author: toLong(pixel.author),
                tag: toLong(pixel.tag),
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

        await this.writeChunk(
            RecordingChunk.encode({
                keyframe: {
                    timestamp: Long.fromNumber(Date.now()),
                    pixels: this.sparsePixels(),
                    width: this.canvas.width,
                    height: this.canvas.height,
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

    async close() {
        if (!this.file) return;

        await this.file.datasync();
        await this.file.close();

        this.file = null;
        this.filename = null;
    }
}
