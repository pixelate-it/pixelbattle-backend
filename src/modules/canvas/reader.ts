import { createReadStream } from "fs";
import { join } from "path";
import { RecordingChunk, type Header, type PixelData } from "@proto";
import { config } from "@core/config";
import { fromLong } from "@utils";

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
     * Byte offset to stop before, exclusive. Chunks starting at or past it are
     * not yielded.
     *
     * A recording is append-only, so "read to EOF" and "read to the offset I
     * measured" are not the same read: a `sync()` can append between the two.
     * Anything that pairs a replay with a decision about the *same* bytes needs
     * this - `revertPixels` measures `recording.length` under the canvas lock
     * and `compact()` filters below exactly that offset, so a plan built by
     * reading past it reverts placements the rewrite then copies through
     * verbatim, and the file and the canvas disagree until the next restart
     * replays the difference back onto the canvas.
     *
     * Expected to be a chunk boundary (a measured file length always is). A
     * chunk straddling it is simply not yielded, and no `trailing` defect is
     * reported for the bytes past it - stopping here is the caller's
     * instruction, not damage.
     */
    end?: number;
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
    /**
     * The chunk's encoded body, length prefix excluded.
     *
     * For a reader that has to write chunks back out - compaction is the only
     * one - so an untouched chunk is copied rather than re-encoded. A protobuf
     * round trip is faithful to the fields this build knows about and to
     * nothing else, which is the wrong bet to make against a file another
     * implementation also writes.
     *
     * **A view into the read buffer, valid until the next iteration.** Copy it
     * if it has to outlive the loop.
     */
    body: Buffer;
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
    const end = options.end;

    // Nothing to read, and `createReadStream` would reject `end < start`.
    if (end !== undefined && end <= start) return;

    const stream = createReadStream(filepath, {
        highWaterMark: READ_BLOCK_SIZE,
        start,
        // Inclusive, unlike `end` itself - which names the first byte *not*
        // wanted, the way every other offset in this file does.
        ...(end !== undefined ? { end: end - 1 } : {}),
    });

    // Bytes read but not yet consumed by a complete chunk.
    let buffered: Buffer = Buffer.alloc(0);
    // Absolute position of `buffered[0]` within the file.
    let base = start;

    /* Blocks that have arrived but are not yet joined to `buffered`, and how
     * many bytes they add up to.
     *
     * A block is `READ_BLOCK_SIZE` (1 MiB) and a chunk is not bounded by it: a
     * moderator's fill over a whole canvas is one delta of some 40 MB. Joining
     * each block to what was already held copies everything held so far, every
     * time, so a chunk of `n` blocks cost `n * (n + 1) / 2` blocks of copying -
     * measured at about 0.8 GB moved to read that one chunk. Holding the blocks
     * apart until the chunk is complete copies each byte once. */
    const arrived: Buffer[] = [];
    let arrivedBytes = 0;

    /* How many bytes `buffered` has to hold before there is anything to decode:
     * the length prefix, and then, once that has been read, the whole chunk it
     * announces. Nothing is joined or looked at until then. */
    let need = 4;

    try {
        for await (const block of stream) {
            arrived.push(block as Buffer);
            arrivedBytes += (block as Buffer).length;

            if (buffered.length + arrivedBytes < need) continue;

            buffered = Buffer.concat([buffered, ...arrived]);
            arrived.length = 0;
            arrivedBytes = 0;
            need = 4;

            let offset = 0;

            while (buffered.length - offset >= 4) {
                // Before the length prefix is even read: a chunk beginning at
                // or past the bound is not this read's business.
                if (end !== undefined && base + offset >= end) return;

                const length = buffered.readUInt32BE(offset);

                if (length === 0 || length > MAX_CHUNK_SIZE) {
                    options.onDefect?.("length", { file: filepath, length });
                    return;
                }

                if (buffered.length - offset - 4 < length) {
                    need = 4 + length;
                    break;
                }

                const body = buffered.subarray(offset + 4, offset + 4 + length);

                let chunk: RecordingChunk;
                try {
                    chunk = RecordingChunk.decode(body);
                } catch (err) {
                    options.onDefect?.("decode", { file: filepath, err });
                    return;
                }

                yield { chunk, offset: base + offset, size: 4 + length, body };

                offset += 4 + length;
            }

            buffered = buffered.subarray(offset);
            base += offset;
        }

        /* Not when a bound was given: whatever is left over is the chunk that
         * straddles it, or the caller's own cut through the file. Reporting
         * that as damage would have `revertPixels` refuse a rollback over a
         * recording that is perfectly intact. */
        if (buffered.length + arrivedBytes && end === undefined) {
            options.onDefect?.("trailing", {
                file: filepath,
                trailing: buffered.length + arrivedBytes,
            });
        }
    } finally {
        stream.destroy();
    }
}

/**
 * A chunk normalised into what a consumer actually cares about.
 *
 * The point of this layer is that nobody re-implements the header/keyframe/
 * delta switch, the sized-keyframe-is-a-resize rule, or the "which keyframes are
 * resizes" question - all three are easy to get subtly wrong.
 */
export type RecordingEvent =
    | { type: "header"; header: Header; gameId: bigint | null }
    /**
     * The canvas' window changed - or, as the second chunk of every file, was
     * established. Carries no pixels: a coordinate means the same pixel on
     * both sides, so a reader keeps what it holds and moves it, dropping only
     * what a cut put outside.
     */
    | {
          type: "resize";
          width: number;
          height: number;
          /** The canvas' top-left corner, in the pixels' own coordinates. */
          minX: number;
          minY: number;
          at: number | null;
      }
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
 * which is the flush rather than the placement. Zero means the flush itself,
 * and the flush is a real instant - the pixel was on the canvas by then.
 */
export function pixelPlacedAt(
    deltaAt: number | null,
    pixel: PixelData,
): number | null {
    if (deltaAt === null) return null;

    /* Zero is the delta's own timestamp, and since format v11 it is the only
     * thing an undated pixel can say - `PixelData.offset` has no presence bit
     * to distinguish "none recorded" with. */
    const placed = deltaAt - (pixel.offset ?? 0);

    return placed > 0 ? placed : deltaAt;
}

/**
 * Normalises one decoded chunk into the events it represents.
 *
 * The timestamp is read once, off the chunk, because that is where it lives -
 * it used to be repeated on each payload and read in each branch. `timestamp`
 * has implicit presence, so 0 and "absent" are the same bytes: read as 0 it
 * would claim the epoch, read as null it says the time is unknown, which is
 * the only honest reading of a chunk that never carried one.
 *
 * One event per chunk. Deliberately still a list: a chunk that ever expands to
 * several events costs nothing to add here and everything to add at each call
 * site.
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

    const stamp = fromLong(chunk.timestamp);
    const at = stamp ? Number(stamp) : null;

    if (chunk.resize) {
        return [
            {
                type: "resize",
                width: chunk.resize.width ?? 0,
                height: chunk.resize.height ?? 0,
                minX: chunk.resize.minX ?? 0,
                minY: chunk.resize.minY ?? 0,
                at,
            },
        ];
    }

    if (chunk.delta) {
        return [{ type: "delta", changes: chunk.delta.changes ?? [], at }];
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
