import { writeFile } from "fs/promises";
import { join } from "path";
import Long from "long";
import { RecordingChunk } from "@proto";

const AT = 1_700_000_000_000;
export const px = (x: number, author: bigint, color = 0x112233) => ({
    x,
    y: 0,
    color,
    author: Long.fromBigInt(author),
});

/**
 * Writes a minimal but valid recording: header, sizing keyframe, deltas.
 *
 * `at: null` omits the chunk's own timestamp entirely - the legacy,
 * pre-offset-tracking shape `pixelPlacedAt` reads as "no known time" for
 * every pixel in it, rather than a delta whose flush just happens to be
 * some real, non-null number.
 */
export async function writeRecording(
    dir: string,
    name: string,
    deltas: { at: number | null; changes: object[] }[],
) {
    const chunks: RecordingChunk[] = [
        RecordingChunk.create({
            timestamp: Long.fromNumber(AT),
            header: {
                version: 3,
                name: "Season",
                startedAt: Long.fromNumber(AT),
            },
        }),
        RecordingChunk.create({
            timestamp: Long.fromNumber(AT),
            resize: { width: 4, height: 4, minX: 0, minY: 0 },
        }),
        ...deltas.map((delta) =>
            RecordingChunk.create({
                ...(delta.at !== null
                    ? { timestamp: Long.fromNumber(delta.at) }
                    : {}),
                delta: { changes: delta.changes as never },
            }),
        ),
    ];

    const buffer = Buffer.concat(
        chunks.map((chunk) => {
            const body = RecordingChunk.encode(chunk).finish();
            const prefix = Buffer.allocUnsafe(4);
            prefix.writeUInt32BE(body.byteLength);
            return Buffer.concat([prefix, Buffer.from(body)]);
        }),
    );

    await writeFile(join(dir, name), buffer);

    return name;
}
