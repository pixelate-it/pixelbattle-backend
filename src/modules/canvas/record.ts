import { mkdir, open, opendir } from "fs/promises";
import type { FileHandle } from "fs/promises";
import { join } from "path";
import Long from "long";
import { RecordingChunk } from "@proto";
import type { CanvasService } from "./service";
import { config } from "@core/config";

const KEYFRAME_PIXEL_THRESHOLD = 50_000;
const KEYFRAME_MAX_INTERVAL_MS = 60_000 * 10;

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

    private constructor(private readonly canvas: CanvasService) {}

    static async create(canvas: CanvasService) {
        const service = new RecordingService(canvas);
        await service.init();
        return service;
    }

    private async init() {
        await mkdir(config.recording.dir, { recursive: true });

        const lastFile = await this.findLastRecording();

        if (lastFile) {
            await this.recover(lastFile);
            this.file = await open(lastFile, "a");
        } else {
            const filename = join(config.recording.dir, `${Date.now()}.pbr`);
            this.file = await open(filename, "a");

            await this.writeChunk(
                RecordingChunk.encode({
                    header: {
                        version: 1,
                        width: this.canvas.width,
                        height: this.canvas.height,
                        name: config.recording.name,
                        startedAt: Long.fromNumber(Date.now())
                    }
                }).finish()
            );

            await this.writeKeyframe();
        }
    }

    private async findLastRecording(): Promise<string | null> {
        try {
            const dir = await opendir(config.recording.dir);
            let last: string | null = null;
            let lastTs = 0;

            for await (const entry of dir) {
                if (!entry.name.endsWith(".pbr")) continue;
                const ts = parseInt(entry.name);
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
                if (bytesRead < 4) break;

                const chunkLen = lengthBuf.readUInt32BE();
                const chunkBuf = Buffer.alloc(chunkLen);
                const { bytesRead: chunkRead } = await file.read(
                    chunkBuf,
                    0,
                    chunkLen
                );
                if (chunkRead < chunkLen) break;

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
                                        tag: fromLong(p.tag)
                                    }
                                ])
                        );
                        pendingDeltas = [];
                    } else if (chunk.delta) {
                        const changes = (chunk.delta.changes ?? [])
                            .filter((c) => c.id != null && c.color != null)
                            .map((c) => ({
                                id: c.id!,
                                color: c.color!,
                                author: fromLong(c.author),
                                tag: fromLong(c.tag)
                            }));
                        pendingDeltas.push(changes);
                    }
                } catch {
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
        if (!this.file || !changedPixelIds.size) return;

        const changes = Array.from(changedPixelIds).map((id) => {
            const pixel = this.canvas.getPixel(id)!;
            return {
                id,
                color: this.canvas.getColor(id),
                author: toLong(pixel.author),
                tag: toLong(pixel.tag)
            };
        });

        await this.writeChunk(
            RecordingChunk.encode({
                delta: {
                    timestamp: Long.fromNumber(Date.now()),
                    changes
                }
            }).finish()
        );

        this.deltasSinceKeyframe += changedPixelIds.size;

        const shouldKeyframe =
            Date.now() - this.lastKeyframeAt >= KEYFRAME_MAX_INTERVAL_MS ||
            this.deltasSinceKeyframe >= KEYFRAME_PIXEL_THRESHOLD;

        if (shouldKeyframe) await this.writeKeyframe();
    }

    private async writeKeyframe() {
        if (!this.file) return;

        const pixels = Array.from(this.canvas.pixels.entries())
            .filter(
                ([id, pixel]) =>
                    pixel.author !== null ||
                    pixel.tag !== null ||
                    this.canvas.getColor(id) !== 0xffffff
            )
            .map(([id, pixel]) => ({
                id,
                color: this.canvas.getColor(id),
                author: toLong(pixel.author),
                tag: toLong(pixel.tag)
            }));

        await this.writeChunk(
            RecordingChunk.encode({
                keyframe: {
                    timestamp: Long.fromNumber(Date.now()),
                    pixels
                }
            }).finish()
        );
        await this.file.datasync();

        this.lastKeyframeAt = Date.now();
        this.deltasSinceKeyframe = 0;
    }

    private async writeChunk(data: Uint8Array) {
        if (!this.file) return;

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
