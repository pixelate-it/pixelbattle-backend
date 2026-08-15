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

const keyframe = (over: object = {}) =>
    RecordingChunk.create({
        timestamp: Long.fromNumber(AT),
        keyframe: { pixels: [], ...over },
    });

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
            keyframe({ width: 4, height: 3 }),
            delta(1_700_000_001_000, [{ id: 5, color: 0x0000ff }]),
        ]);

        const path = await write("a.mltn", buffer);
        const entries = await Array.fromAsync(readRecording(path));

        expect(entries).toHaveLength(3);
        expect(entries[0]!.chunk.header).toBeTruthy();
        expect(entries[1]!.chunk.keyframe).toBeTruthy();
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
            frame([
                header(),
                keyframe({ width: 4, height: 3 }),
                delta(1_700_000_002_000),
            ]),
        );

        const all = await Array.fromAsync(readRecording(path));
        const second = all[1]!;

        const resumed = await Array.fromAsync(
            readRecording(path, { start: second.offset }),
        );

        expect(resumed).toHaveLength(2);
        expect(resumed[0]!.offset).toBe(second.offset);
        expect(resumed[0]!.chunk.keyframe).toBeTruthy();
    });

    test("stops at a corrupt length without throwing", async () => {
        const good = frame([header(), keyframe({ width: 2, height: 2 })]);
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
        const good = frame([header(), keyframe({ width: 2, height: 2 })]);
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
    /* Geometry and contents are different chunks, so classifying them is no
     * longer a judgement about which fields are present - which is most of
     * why the split was worth making. */
    test("tells a window change from a restatement of contents", async () => {
        const path = await write(
            "e.mltn",
            frame([
                header(),
                resize(),
                keyframe(),
                resize({ width: 8, height: 6, minX: -4, minY: -3 }),
            ]),
        );

        const events = await Array.fromAsync(readRecordingEvents(path));

        expect(events.map((event) => event.type)).toEqual([
            "header",
            "resize",
            "keyframe",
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
            frame([
                header(),
                keyframe({ width: 2, height: 2 }),
                delta(1_700_000_003_000),
                delta(0),
            ]),
        );

        const events = await Array.fromAsync(readRecordingEvents(path));
        const deltas = events.filter((event) => event.type === "delta");

        expect(deltas[0]).toMatchObject({ at: 1_700_000_003_000 });
        expect(deltas[1]).toMatchObject({ at: null });
    });
});
