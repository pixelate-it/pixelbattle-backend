import { createReadStream } from "fs";
import { join } from "path";
import Long from "long";
import { RecordingChunk, type Header, type PixelData } from "@proto";
import { config } from "@core/config";

/* Matches molten's own reader (internal/format/reader.go). A length outside
 * this range means the file is corrupt, not that the chunk is large. */
export const MAX_CHUNK_SIZE = 64 << 20;

/* Recovery reads the whole delta log now that periodic keyframes are gone, so
 * it streams in blocks instead of issuing two syscalls per chunk. */
export const READ_BLOCK_SIZE = 1 << 20;

/**
 * Resolves a `MongoGame.recording` basename against the recordings directory.
 *
 * `config.recording.dir` is deliberately read at call time rather than
 * captured - that is what lets the tests point it at a scratch directory.
 */
export function recordingPath(filename: string): string {
    return join(config.recording.dir, filename);
}

/** Why a read stopped short of the end of the file. */
export type RecordingDefect = "length" | "decode" | "trailing";

export interface ReadRecordingOptions {
    /**
     * Byte offset to resume from. Must be a chunk boundary - the framing is
     * self-delimiting forwards only, so a mid-chunk start decodes garbage.
     */
    start?: number;
    /**
     * Called when the read stops early. A recording is append-only and every
     * reader (molten included) treats the first bad chunk as the end of the
     * file, so this is a diagnostic, not an error to recover from.
     */
    onDefect?: (
        defect: RecordingDefect,
        detail: Record<string, unknown>,
    ) => void;
}

export interface RecordingChunkEntry {
    chunk: RecordingChunk;
    /** Byte offset of this chunk's 4-byte length prefix. */
    offset: number;
    /** Bytes this chunk occupies, length prefix included. */
    size: number;
}

/**
 * Yields decoded chunks from a length-prefixed recording, stopping at the
 * first truncated or corrupt one so a partially-written tail costs at most the
 * last chunk rather than the whole file.
 *
 * Streaming only: chunks are variable-length and nothing stores their offsets,
 * so a reader either starts at byte 0 or at an offset it learned from an
 * earlier pass.
 */
export async function* readRecording(
    filepath: string,
    options: ReadRecordingOptions = {},
): AsyncGenerator<RecordingChunkEntry> {
    const start = options.start ?? 0;

    const stream = createReadStream(filepath, {
        highWaterMark: READ_BLOCK_SIZE,
        start,
    });

    // Bytes read but not yet consumed by a complete chunk.
    let buffered: Buffer = Buffer.alloc(0);
    // Absolute position of `buffered[0]` within the file.
    let base = start;

    try {
        for await (const block of stream) {
            buffered = buffered.length
                ? Buffer.concat([buffered, block as Buffer])
                : Buffer.from(block as Buffer);

            let offset = 0;

            while (buffered.length - offset >= 4) {
                const length = buffered.readUInt32BE(offset);

                if (length === 0 || length > MAX_CHUNK_SIZE) {
                    options.onDefect?.("length", { file: filepath, length });
                    return;
                }

                if (buffered.length - offset - 4 < length) break;

                const body = buffered.subarray(offset + 4, offset + 4 + length);

                let chunk: RecordingChunk;
                try {
                    chunk = RecordingChunk.decode(body);
                } catch (err) {
                    options.onDefect?.("decode", { file: filepath, err });
                    return;
                }

                yield { chunk, offset: base + offset, size: 4 + length };

                offset += 4 + length;
            }

            buffered = buffered.subarray(offset);
            base += offset;
        }

        if (buffered.length) {
            options.onDefect?.("trailing", {
                file: filepath,
                trailing: buffered.length,
            });
        }
    } finally {
        stream.destroy();
    }
}

const fromLong = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return BigInt(value);
    return value.toBigInt();
};

/**
 * A chunk normalised into what a consumer actually cares about.
 *
 * The point of this layer is that nobody re-implements the header/keyframe/
 * delta switch, the sized-keyframe-is-a-resize rule, or the "which keyframes are
 * resizes" question - all three are easy to get subtly wrong.
 */
export type RecordingEvent =
    | { type: "header"; header: Header; gameId: bigint | null }
    /** A sized keyframe: molten's only resize signal. Carries the whole canvas. */
    | {
          type: "resize";
          width: number;
          height: number;
          /**
           * Where this canvas' local (0, 0) sits relative to the season's
           * canonical (0, 0) - `canonical = local - origin`.
           *
           * The whole reason a reader can follow art across a resize: a local
           * id means something different on either side of one, and this is
           * what converts both sides into the coordinates that do not move.
           * Zero for a pre-v4 recording, which is the only answer available
           * and the right one for a season that never expanded.
           */
          originX: number;
          originY: number;
          pixels: PixelData[];
          at: number | null;
      }
    | { type: "keyframe"; pixels: PixelData[]; at: number | null }
    | {
          type: "delta";
          changes: PixelData[];
          /** The flush time. Individual pixels carry an offset back from it. */
          at: number | null;
      };

/**
 * When a pixel in a delta was actually painted.
 *
 * `PixelData.offset` counts milliseconds back from the delta's own timestamp,
 * which is the flush rather than the placement. Absent - every recording
 * written before the field - the flush is the best answer available.
 */
export function pixelPlacedAt(
    deltaAt: number | null,
    pixel: PixelData,
): number | null {
    if (deltaAt === null) return null;

    const offset = pixel.offset;
    if (!offset) return deltaAt;

    const placed = deltaAt - offset;

    return placed > 0 ? placed : deltaAt;
}

/**
 * Normalises one decoded chunk into the events it represents.
 *
 * One event per chunk, except that a sized keyframe is a `resize` rather than a
 * `keyframe` - the size is what makes it one.
 *
 * Exposed separately from `readRecordingEvents` for readers that need to keep
 * each event paired with the byte range it came from (see ReplaySession).
 */
export function toRecordingEvents(chunk: RecordingChunk): RecordingEvent[] {
    if (chunk.header) {
        return [
            {
                type: "header",
                header: chunk.header,
                gameId: fromLong(chunk.header.gameId),
            },
        ];
    }

    if (chunk.keyframe) {
        const { width, height, pixels } = chunk.keyframe;
        const stamp = fromLong(chunk.keyframe.timestamp);
        const at = stamp ? Number(stamp) : null;

        return [
            width != null && height != null
                ? {
                      type: "resize",
                      width,
                      height,
                      originX: chunk.keyframe.originX ?? 0,
                      originY: chunk.keyframe.originY ?? 0,
                      pixels: pixels ?? [],
                      at,
                  }
                : { type: "keyframe", pixels: pixels ?? [], at },
        ];
    }

    if (chunk.delta) {
        const at = fromLong(chunk.delta.timestamp);

        return [
            {
                type: "delta",
                changes: chunk.delta.changes ?? [],
                /* `timestamp` has implicit presence, so 0 and "absent" are
                 * the same bytes. Read as 0 it would claim the epoch; read as
                 * null it says the time is unknown, which is the only honest
                 * reading of a chunk that never carried one. */
                at: at ? Number(at) : null,
            },
        ];
    }

    return [];
}

/** Streams a recording as normalised events. */
export async function* readRecordingEvents(
    filepath: string,
    options?: ReadRecordingOptions,
): AsyncGenerator<RecordingEvent> {
    for await (const { chunk } of readRecording(filepath, options)) {
        yield* toRecordingEvents(chunk);
    }
}
