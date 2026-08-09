import { describe, expect, test } from "bun:test";
import Long from "long";
import type { PixelData } from "@proto";
import type { RecordingEvent } from "./reader";
import { BLANK_COLOR, planRollback, type LiveCanvas } from "./rollback";
import type { PixelMeta } from "./types";

const NOW = 1_700_000_000_000;
const CUTOFF = NOW - 3 * 60 * 60 * 1000;

const BOT = 66n;
const HUMAN = 7n;

const px = (
    id: number,
    color: number,
    author: bigint | null = null,
    tag: bigint | null = null,
): PixelData => ({
    id,
    color,
    ...(author === null ? {} : { author: Long.fromBigInt(author) }),
    ...(tag === null ? {} : { tag: Long.fromBigInt(tag) }),
});

async function* stream(events: RecordingEvent[]) {
    for (const event of events) yield event;
}

/**
 * The sizing keyframe every recording opens with.
 *
 * Prepended unless a case supplies its own: a file without one is refused
 * structurally by every reader, since it is the only chunk that says how wide
 * the canvas is.
 */
const OPENING: RecordingEvent = {
    type: "resize",
    originX: 0,
    originY: 0,
    at: CUTOFF - 3_600_000,
    width: 4,
    height: 4,
    pixels: [],
};

/**
 * A live canvas built by applying every event, offender included - which is
 * what the real one is: the recording played back in full.
 */
function liveFrom(events: RecordingEvent[], width = 4, height = 4): LiveCanvas {
    const colors = new Map<number, number>();
    const metas = new Map<number, PixelMeta>();

    for (const event of events) {
        /* A sized keyframe restates the whole canvas at new addressing, so the
         * canvas after one is exactly what it carries - the same reason the
         * plan reframes rather than merging. Without this the stand-in keeps
         * pre-resize ids that name somewhere else now. */
        if (event.type === "resize") {
            colors.clear();
            metas.clear();
        }

        const pixels =
            event.type === "delta"
                ? event.changes
                : event.type === "resize" || event.type === "keyframe"
                  ? event.pixels
                  : [];

        for (const pixel of pixels) {
            if (pixel.id == null) continue;

            colors.set(pixel.id, pixel.color ?? BLANK_COLOR);
            metas.set(pixel.id, {
                id: pixel.id,
                author: pixel.author ? BigInt(pixel.author.toString()) : null,
                tag: pixel.tag ? BigInt(pixel.tag.toString()) : null,
                placedAt: event.type === "delta" ? (event.at ?? null) : null,
            });
        }
    }

    return {
        width,
        height,
        getColor: (id) => colors.get(id) ?? BLANK_COLOR,
        getPixel: (id) => metas.get(id),
    };
}

const plan = (
    events: RecordingEvent[],
    offender: bigint,
    live?: LiveCanvas,
    width = 4,
    height = 4,
) => {
    const full = events[0]?.type === "resize" ? events : [OPENING, ...events];

    return planRollback(
        stream(full),
        offender,
        CUTOFF,
        live ?? liveFrom(full, width, height),
    );
};

describe("planRollback", () => {
    test("puts back what the offender painted over", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(5, 0x112233, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 60_000,
                changes: [px(5, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                id: 5,
                color: 0x112233,
                author: HUMAN,
                tag: null,
                // The real placement time, not a bound.
                placedAt: CUTOFF - 60_000,
            },
        ]);
    });

    test("blanks a pixel nobody had painted before them", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF + 60_000,
                    changes: [px(9, 0x000000, BOT)],
                },
            ],
            BOT,
        );

        expect(restore).toEqual([
            {
                id: 9,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        ]);
    });

    /**
     * The case the old plan got wrong, and the reason for replaying at all.
     *
     * It reconstructed "the state at the cutoff" and put that back - here, the
     * human's red. But the human painted blue *after* the bot, and would have
     * done so whether or not the bot existed. Restoring red deletes a
     * legitimate placement; replaying without the bot keeps it.
     */
    test("keeps a placement somebody made in between", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(5, 0xff0000, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [px(5, 0x000000, BOT)],
            },
            {
                type: "delta",
                at: CUTOFF + 20_000,
                changes: [px(5, 0x0000ff, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 30_000,
                changes: [px(5, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                id: 5,
                color: 0x0000ff,
                author: HUMAN,
                tag: null,
                placedAt: CUTOFF + 20_000,
            },
        ]);
    });

    test("leaves the offender's older work alone", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(5, 0x000000, BOT)],
            },
        ];

        expect((await plan(events, BOT)).restore).toEqual([]);
    });

    /* A delta's timestamp is its flush, so one chunk holds placements from
     * both sides of the cutoff and only the later half is undone. */
    test("splits a delta that straddles the cutoff by each pixel's offset", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [
                    // Placed 11s before the flush, so 1s *before* the cutoff.
                    { ...px(0, 0x112233, BOT), offset: 11_000 },
                    // Placed 5s before the flush, so after it.
                    { ...px(1, 0x000000, BOT), offset: 5_000 },
                ],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                id: 1,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        ]);
    });

    /**
     * A resize keyframe is a snapshot, not a diff, so replaying it as written
     * would import the offender's pixels straight back. The geometry is taken
     * from it and the contents stay the replay's own, shifted by the change in
     * origin - which is why a rollback now works through any number of resizes.
     */
    test("follows the artwork through a resize", async () => {
        const events: RecordingEvent[] = [
            {
                type: "resize",
                originX: 0,
                originY: 0,
                at: CUTOFF - 120_000,
                width: 4,
                height: 4,
                pixels: [],
            },
            {
                type: "delta",
                at: CUTOFF - 60_000,
                // Canonical (1, 1) - local id 5 on a 4-wide canvas.
                changes: [px(5, 0xff0000, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [px(5, 0x000000, BOT)],
            },
            {
                type: "resize",
                originX: 2,
                originY: 2,
                at: CUTOFF + 60_000,
                width: 8,
                height: 8,
                // The same art, now local (3, 3) - id 27 on an 8-wide canvas.
                pixels: [px(27, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT, undefined, 8, 8);

        expect(restore).toEqual([
            {
                id: 27,
                color: 0xff0000,
                author: HUMAN,
                tag: null,
                placedAt: CUTOFF - 60_000,
            },
        ]);
    });

    /* Diffing a replay against a canvas of another size would "restore" every
     * pixel on it to nonsense, so it answers with nothing at all. */
    test("says nothing when the replay and the canvas disagree on size", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF + 60_000,
                    changes: [px(9, 0x000000, BOT)],
                },
            ],
            BOT,
            {
                width: 16,
                height: 16,
                getColor: () => BLANK_COLOR,
                getPixel: () => undefined,
            },
        );

        expect(restore).toEqual([]);
    });
});
