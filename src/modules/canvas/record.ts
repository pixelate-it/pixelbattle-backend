import { copyFile, mkdir, open, opendir } from "fs/promises";
import type { FileHandle } from "fs/promises";
import { basename, join } from "path";
import Long from "long";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk } from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";

const KEYFRAME_PIXEL_THRESHOLD = 50_000;
const KEYFRAME_MAX_INTERVAL_MS = 60_000 * 10;

const LEGACY_EXTENSION = ".pbr";
const EXTENSION = ".mltn";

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

export class RecordingService {
    private file: FileHandle | null = null;
    private deltasSinceKeyframe = 0;
    private lastKeyframeAt = 0;

    private constructor(
        private readonly canvas: CanvasService,
        private readonly logger: FastifyBaseLogger,
    ) {}

    static async create(canvas: CanvasService, logger: FastifyBaseLogger) {
        const service = new RecordingService(canvas, logger);
        await service.init();
        return service;
    }

    private async init() {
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

        if (lastFile) {
            await this.recover(lastFile);
            this.file = await open(lastFile, "a");
        } else {
            const filename = join(
                config.recording.dir,
                `${Date.now()}${EXTENSION}`,
            );
            this.file = await open(filename, "a");

            await this.writeChunk(
                RecordingChunk.encode({
                    header: {
                        version: 2,
                        name: config.recording.name,
                        startedAt: Long.fromNumber(Date.now()),
                    },
                }).finish(),
            );

            /* the header no longer carries width/height, so the first
             * keyframe of a fresh recording establishes them instead;
             * pixels are omitted since the canvas is still blank */
            await this.writeChunk(
                RecordingChunk.encode({
                    keyframe: {
                        timestamp: Long.fromNumber(Date.now()),
                        width: this.canvas.width,
                        height: this.canvas.height,
                    },
                }).finish(),
            );

            this.lastKeyframeAt = Date.now();
        }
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

                const ts = parseInt(match[1]);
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

    private async recover(filepath: string) {
        const file = await open(filepath, "r");

        try {
            let lastKeyframePixels: Map<
                number,
                {
                    color: number;
                    author: bigint | null;
                    tag: bigint | null;
                }
            > | null = null;

            let pendingDeltas: Array<
                {
                    id: number;
                    color: number;
                    author: bigint | null;
                    tag: bigint | null;
                }[]
            > = [];

            const lengthBuf = Buffer.alloc(4);

            while (true) {
                const { bytesRead } = await file.read(lengthBuf, 0, 4);
                if (bytesRead === 0) break; // clean EOF, nothing more to read

                if (bytesRead < 4) {
                    this.logger.warn(
                        { file: filepath, bytesRead },
                        "recording.truncated_chunk_length",
                    );
                    break;
                }

                const chunkLen = lengthBuf.readUInt32BE();
                const chunkBuf = Buffer.alloc(chunkLen);
                const { bytesRead: chunkRead } = await file.read(
                    chunkBuf,
                    0,
                    chunkLen,
                );
                if (chunkRead < chunkLen) {
                    this.logger.warn(
                        { file: filepath, chunkLen, chunkRead },
                        "recording.truncated_chunk_body",
                    );
                    break;
                }

                try {
                    const chunk = RecordingChunk.decode(chunkBuf);

                    if (chunk.keyframe) {
                        lastKeyframePixels = new Map(
                            (chunk.keyframe.pixels ?? [])
                                .filter((p) => p.id != null && p.color != null)
                                .map((p) => [
                                    p.id!,
                                    {
                                        color: p.color!,
                                        author: fromLong(p.author),
                                        tag: fromLong(p.tag),
                                    },
                                ]),
                        );
                        pendingDeltas = [];
                    } else if (chunk.delta) {
                        const changes = (chunk.delta.changes ?? [])
                            .filter((c) => c.id != null && c.color != null)
                            .map((c) => ({
                                id: c.id!,
                                color: c.color!,
                                author: fromLong(c.author),
                                tag: fromLong(c.tag),
                            }));
                        pendingDeltas.push(changes);
                    }
                } catch (err) {
                    this.logger.warn(
                        { file: filepath, err },
                        "recording.corrupt_chunk",
                    );
                    break;
                }
            }

            if (!lastKeyframePixels) return;

            for (const [id, pixel] of lastKeyframePixels) {
                this.canvas.setColor(id, pixel.color);
                const existing = this.canvas.getPixel(id);
                if (existing) {
                    existing.author = pixel.author;
                    existing.tag = pixel.tag;
                }
            }

            for (const changes of pendingDeltas) {
                for (const change of changes) {
                    this.canvas.setColor(change.id, change.color);
                    const existing = this.canvas.getPixel(change.id);
                    if (existing) {
                        existing.author = change.author;
                        existing.tag = change.tag;
                    }
                }
            }

            this.lastKeyframeAt = Date.now();
        } finally {
            await file.close();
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

        this.deltasSinceKeyframe += changedPixelIds.size;

        const shouldKeyframe =
            Date.now() - this.lastKeyframeAt >= KEYFRAME_MAX_INTERVAL_MS ||
            this.deltasSinceKeyframe >= KEYFRAME_PIXEL_THRESHOLD;

        if (shouldKeyframe) await this.writeKeyframe();
    }

    private async writeKeyframe() {
        if (!this.file) {
            this.logger.error({}, "recording.write_skipped_no_file_handle");
            return;
        }

        const pixels = Array.from(this.canvas.pixels.entries())
            .filter(
                ([id, pixel]) =>
                    pixel.author !== null ||
                    pixel.tag !== null ||
                    this.canvas.getColor(id) !== 0xffffff,
            )
            .map(([id, pixel]) => ({
                id,
                color: this.canvas.getColor(id),
                author: toLong(pixel.author),
                tag: toLong(pixel.tag),
            }));

        /* width/height are only set on the bridging keyframe written
         * right after a fresh header, or on a future resize; routine
         * re-keyframing doesn't need to repeat them */
        await this.writeChunk(
            RecordingChunk.encode({
                keyframe: {
                    timestamp: Long.fromNumber(Date.now()),
                    pixels,
                },
            }).finish(),
        );
        await this.file.datasync();

        this.lastKeyframeAt = Date.now();
        this.deltasSinceKeyframe = 0;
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
    }
}
