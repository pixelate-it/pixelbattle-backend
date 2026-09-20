import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import { RecordingChunk } from "@proto";
import {
    readRecording,
    readRecordingEvents,
    type RecordingDefect,
} from "./reader";

let dir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-reader-"));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** Frames chunks the way writeChunk does: uint32 BE length, then the body. */
function frame(chunks: RecordingChunk[]): Buffer {
    return Buffer.concat(
        chunks.map((chunk) => {
            const body = RecordingChunk.encode(chunk).finish();
            const prefix = Buffer.allocUnsafe(4);

            prefix.writeUInt32BE(body.byteLength);

            return Buffer.concat([prefix, Buffer.from(body)]);
        }),
    );
}

async function write(name: string, buffer: Buffer) {
    const path = join(dir, name);
    await writeFile(path, buffer);
    return path;
}

const header = (over: object = {}) =>
    RecordingChunk.create({
        header: {
            version: 3,
            name: "Season 1",
            startedAt: Long.fromNumber(1_700_000_000_000),
            ...over,
        },
    });

/* The timestamp is on the chunk, not the payload - see RecordingChunk in
 * molten/ore/record.proto. */
const AT = 1_700_000_000_000;

const resize = (over: object = {}) =>
    RecordingChunk.create({
        timestamp: Long.fromNumber(AT),
        resize: { width: 4, height: 3, minX: 0, minY: 0, ...over },
    });

const delta = (at: number, changes: object[] = []) =>
    RecordingChunk.create({
        timestamp: Long.fromNumber(at),
        delta: { changes },
    });

describe("readRecording", () => {
    test("yields chunks in order with their byte positions", async () => {
        const buffer = frame([
            header(),
            resize(),
            delta(1_700_000_001_000, [{ x: 1, y: 1, color: 0x0000ff }]),
        ]);

        const path = await write("a.mltn", buffer);
        const entries = await Array.fromAsync(readRecording(path));

        expect(entries).toHaveLength(3);
        expect(entries[0]!.chunk.header).toBeTruthy();
        expect(entries[1]!.chunk.resize).toBeTruthy();
        expect(entries[2]!.chunk.delta).toBeTruthy();

        // Offsets are absolute and contiguous, and cover the whole file.
        expect(entries[0]!.offset).toBe(0);

        for (let i = 1; i < entries.length; i++) {
            expect(entries[i]!.offset).toBe(
                entries[i - 1]!.offset + entries[i - 1]!.size,
            );
        }

        const last = entries.at(-1)!;
        expect(last.offset + last.size).toBe(buffer.length);
    });

    test("resumes from a chunk boundary learned on an earlier pass", async () => {
        const path = await write(
            "b.mltn",
            frame([header(), resize(), delta(1_700_000_002_000)]),
        );

        const all = await Array.fromAsync(readRecording(path));
        const second = all[1]!;

        const resumed = await Array.fromAsync(
            readRecording(path, { start: second.offset }),
        );

        expect(resumed).toHaveLength(2);
        expect(resumed[0]!.offset).toBe(second.offset);
        expect(resumed[0]!.chunk.resize).toBeTruthy();
    });

    test("stops at a corrupt length without throwing", async () => {
        const good = frame([header(), resize()]);
        // A length prefix far beyond the 64 MiB ceiling.
        const bad = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00]);

        const path = await write("c.mltn", Buffer.concat([good, bad]));

        const defects: RecordingDefect[] = [];
        const entries = await Array.fromAsync(
            readRecording(path, {
                onDefect: (defect) => defects.push(defect),
            }),
        );

        expect(entries).toHaveLength(2);
        expect(defects).toEqual(["length"]);
    });

    test("reports a truncated tail and keeps everything before it", async () => {
        const good = frame([header(), resize()]);
        // A prefix promising more body than the file actually holds.
        const partial = Buffer.from([0x00, 0x00, 0x00, 0x40, 0x01, 0x02]);

        const path = await write("d.mltn", Buffer.concat([good, partial]));

        const defects: RecordingDefect[] = [];
        const entries = await Array.fromAsync(
            readRecording(path, {
                onDefect: (defect) => defects.push(defect),
            }),
        );

        expect(entries).toHaveLength(2);
        expect(defects).toEqual(["trailing"]);
    });
});

describe("readRecordingEvents", () => {
    /* A recording is four kinds of chunk and only four: who this file is,
     * where the canvas is, what changed, and that the season is over. The
     * keyframe that used to restate contents is gone - see RecordingChunk. */
    test("normalises the chunks a recording can actually contain", async () => {
        const path = await write(
            "e.mltn",
            frame([
                header(),
                resize(),
                delta(1_700_000_000_000, []),
                resize({ width: 8, height: 6, minX: -4, minY: -3 }),
            ]),
        );

        const events = await Array.fromAsync(readRecordingEvents(path));

        expect(events.map((event) => event.type)).toEqual([
            "header",
            "resize",
            "delta",
            "resize",
        ]);
        expect(events[3]).toMatchObject({
            width: 8,
            height: 6,
            minX: -4,
            minY: -3,
        });
        // A Resize carries no pixels at all - that is the point of it.
        expect(events[3]).not.toHaveProperty("pixels");
    });

    /* record.v1 put width/height on the header, and those field numbers are
     * reserved now - so a header is only ever a header, and a file that leans
     * on it to declare a size has no size at all. */
    test("a header never declares a size, whatever it carries", async () => {
        const path = await write("f.mltn", frame([header()]));

        const events = await Array.fromAsync(readRecordingEvents(path));

        expect(events).toHaveLength(1);
        expect(events[0]!.type).toBe("header");
    });

    test("normalises delta timestamps, treating an unstamped 0 as unknown", async () => {
        const path = await write(
            "g.mltn",
            frame([header(), resize(), delta(1_700_000_003_000), delta(0)]),
        );

        const events = await Array.fromAsync(readRecordingEvents(path));
        const deltas = events.filter((event) => event.type === "delta");

        expect(deltas[0]).toMatchObject({ at: 1_700_000_003_000 });
        expect(deltas[1]).toMatchObject({ at: null });
    });
});

/**
 * A recording is append-only, so "read to EOF" and "read to the offset I
 * measured" are different reads - a flush can land between the two. Anything
 * that pairs a replay with a decision about the same bytes needs the second
 * one: `revertPixels` measures `recording.length` under the canvas lock and
 * `compact()` filters below exactly that offset, so a plan built by reading
 * past it reverts placements the rewrite copies through verbatim.
 */
describe("readRecording with an end bound", () => {
    test("stops before a chunk that starts at or past the bound", async () => {
        const prefix = frame([header(), resize()]);
        const path = await write(
            "g.mltn",
            Buffer.concat([
                prefix,
                frame([delta(AT, []), delta(AT + 1000, [])]),
            ]),
        );

        const all = await Array.fromAsync(readRecording(path));
        const bounded = await Array.fromAsync(
            readRecording(path, { end: prefix.byteLength }),
        );

        expect(all).toHaveLength(4);
        expect(bounded).toHaveLength(2);
        expect(bounded.at(-1)!.chunk.resize).toBeTruthy();
    });

    test("a bound at the end of the file reads everything", async () => {
        const buffer = frame([header(), resize(), delta(AT, [])]);
        const path = await write("g.mltn", buffer);

        const bounded = await Array.fromAsync(
            readRecording(path, { end: buffer.byteLength }),
        );

        expect(bounded).toHaveLength(3);
    });

    test("a bound of 0 reads nothing, and does not reject", async () => {
        const path = await write("g.mltn", frame([header(), resize()]));

        expect(await Array.fromAsync(readRecording(path, { end: 0 }))).toEqual(
            [],
        );
    });

    /* Stopping where the caller asked is not damage. Reported as a defect, a
     * rollback would refuse to touch a recording that is perfectly intact. */
    test("reports no trailing defect for the bytes past the bound", async () => {
        const prefix = frame([header(), resize()]);
        const path = await write(
            "g.mltn",
            Buffer.concat([prefix, frame([delta(AT, [])])]),
        );

        const defects: RecordingDefect[] = [];

        await Array.fromAsync(
            readRecording(path, {
                end: prefix.byteLength,
                onDefect: (defect) => defects.push(defect),
            }),
        );

        expect(defects).toEqual([]);
    });

    test("a bound mid-chunk yields neither that chunk nor a defect", async () => {
        const prefix = frame([header(), resize()]);
        const path = await write(
            "g.mltn",
            Buffer.concat([prefix, frame([delta(AT, [])])]),
        );

        const defects: RecordingDefect[] = [];
        const chunks = await Array.fromAsync(
            readRecording(path, {
                // Two bytes into the delta's own length prefix.
                end: prefix.byteLength + 2,
                onDefect: (defect) => defects.push(defect),
            }),
        );

        expect(chunks).toHaveLength(2);
        expect(defects).toEqual([]);
    });
});

/* A block is READ_BLOCK_SIZE (1 MiB) and a chunk is not bounded by it - a
 * whole-canvas fill is one delta of tens of megabytes. Every one of these has
 * a chunk that spans several blocks, and several have a length prefix or a
 * chunk boundary that falls inside a block boundary. */
describe("readRecording across block boundaries", () => {
    /** A delta of roughly `bytes`, however many pixels that takes. */
    const bulk = (at: number, bytes: number, seed: number) =>
        delta(
            at,
            Array.from({ length: Math.ceil(bytes / 12) }, (_, i) => ({
                x: (i + seed) % 1000,
                y: Math.floor(i / 1000),
                color: 0x123456 + seed,
            })),
        );

    test("reads chunks much larger than a block, and the small ones between", async () => {
        const chunks = [
            header(),
            resize({ width: 1000, height: 1000 }),
            bulk(AT + 1, 3_500_000, 1),
            delta(AT + 2, [{ x: 1, y: 1, color: 0x0000ff }]),
            bulk(AT + 3, 2_200_000, 2),
            delta(AT + 4, [{ x: 2, y: 2, color: 0x00ff00 }]),
        ];
        const buffer = frame(chunks);

        expect(buffer.byteLength).toBeGreaterThan(5 * (1 << 20));

        const path = await write("big.mltn", buffer);
        const defects: RecordingDefect[] = [];
        const entries = await Array.fromAsync(
            readRecording(path, {
                onDefect: (defect) => defects.push(defect),
            }),
        );

        expect(defects).toEqual([]);
        expect(entries).toHaveLength(chunks.length);

        // Every chunk arrives whole, at the offset the writer put it at.
        let offset = 0;
        entries.forEach((entry, index) => {
            const expected = RecordingChunk.encode(chunks[index]!).finish();

            expect(entry.offset).toBe(offset);
            expect(entry.size).toBe(4 + expected.byteLength);
            expect(Buffer.compare(entry.body, expected)).toBe(0);

            offset += entry.size;
        });

        expect(offset).toBe(buffer.byteLength);
    });

    test("a chunk cut off partway through a later block is a trailing defect", async () => {
        const whole = frame([header(), resize({ width: 1000, height: 1000 })]);
        const big = frame([bulk(AT + 1, 3_000_000, 1)]);

        // Everything but the last kilobyte of the big chunk.
        const path = await write(
            "cut.mltn",
            Buffer.concat([whole, big.subarray(0, big.byteLength - 1000)]),
        );

        const defects: { defect: RecordingDefect; trailing?: unknown }[] = [];
        const entries = await Array.fromAsync(
            readRecording(path, {
                onDefect: (defect, detail) =>
                    defects.push({ defect, trailing: detail.trailing }),
            }),
        );

        expect(entries).toHaveLength(2);
        expect(defects).toEqual([
            { defect: "trailing", trailing: big.byteLength - 1000 },
        ]);
    });

    test("resumes at a boundary that falls inside a block", async () => {
        const prefix = frame([
            header(),
            resize({ width: 1000, height: 1000 }),
            bulk(AT + 1, 1_500_000, 1),
        ]);
        const path = await write(
            "resume.mltn",
            Buffer.concat([prefix, frame([bulk(AT + 2, 2_500_000, 2)])]),
        );

        const entries = await Array.fromAsync(
            readRecording(path, { start: prefix.byteLength }),
        );

        expect(entries).toHaveLength(1);
        expect(entries[0]!.offset).toBe(prefix.byteLength);
        expect(entries[0]!.chunk.delta!.changes!.length).toBe(
            Math.ceil(2_500_000 / 12),
        );
    });
});
