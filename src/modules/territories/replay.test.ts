import { describe, it, expect } from "bun:test";
import Long from "long";
import { pack, type PixelMeta, type RecordingEvent } from "@modules/canvas";
import { TerritoryLedger, type TerritoryRules } from "./ledger";
import { TerritoryReplay } from "./replay";

const RULES: TerritoryRules = {
    sectorSize: 4,
    maturityMs: 1000,
    holdShare: 0.25,
    sampleMs: 500,
    transferWindowMs: 0,
};

const T0 = 1_700_000_000_000;
const A = 1n;
const B = 2n;

const resize = (
    at: number,
    width: number,
    height: number,
    minX = 0,
    minY = 0,
): RecordingEvent => ({ type: "resize", at, width, height, minX, minY });

const delta = (
    at: number,
    pixels: { x: number; y: number; tag: bigint; offset?: number }[],
): RecordingEvent => ({
    type: "delta",
    at,
    changes: pixels.map((p) => ({
        x: p.x,
        y: p.y,
        color: 0,
        tag: Long.fromString(p.tag.toString()),
        author: Long.fromString("900000000000000001"),
        offset: p.offset ?? 0,
    })),
});

const row = (y: number, tag: bigint) =>
    [0, 1, 2, 3].map((x) => ({ x, y, tag }));

function replay() {
    return new TerritoryReplay(RULES, (m) => m.tag);
}

describe("TerritoryReplay", () => {
    it("samples every instant before each event, against its own clock", () => {
        const r = replay();

        r.apply(resize(T0, 16, 16));
        r.apply(delta(T0 + 100, row(0, A)));
        // Matured at T0 + 1100: held from the instant T0 + 1500 onwards.
        r.finish(T0 + 3001);

        // Instants T0+1500, 2000, 2500, 3000: four, each half a minute's worth
        // of one sector.
        expect(r.ledger.scoreboard().get(A)!.score).toBeCloseTo(
            (4 * 500) / 60_000,
            10,
        );
    });

    it("dates a pixel by its offset, not by the flush", () => {
        const r = replay();

        r.apply(resize(T0, 16, 16));
        // Painted at T0 + 100, flushed at T0 + 900.
        r.apply(
            delta(
                T0 + 900,
                row(0, A).map((p) => ({ ...p, offset: 800 })),
            ),
        );
        r.finish(T0 + 1101);

        // Mature at T0 + 1100, so the T0 + 1500 instant would be the first -
        // but T0 + 1000 is still before maturity.
        expect(r.ledger.holderOf(0, 0)).toBeNull();

        r.finish(T0 + 1501);
        expect(r.ledger.holderOf(0, 0)).toBe(A);
    });

    /* The live sampler asks with each instant; so must a replay, or a season's
     * final scores would pay a tag for the time after it was disbanded. */
    it("asks whether a tag stands at each instant it samples", () => {
        const r = new TerritoryReplay(
            RULES,
            (m) => m.tag,
            (tag, at) => !(tag === A && at >= T0 + 2000),
        );

        r.apply(resize(T0, 16, 16));
        r.apply(delta(T0, row(0, A)));
        r.finish(T0 + 3001);

        // Held at T0+1000 and T0+1500; gone from T0+2000.
        expect(r.ledger.holderOf(0, 0)).toBeNull();
        expect(r.ledger.scoreboard().get(A)!.score).toBeCloseTo(
            (2 * 500) / 60_000,
            10,
        );
    });

    it("drops what a cut leaves outside", () => {
        const r = replay();

        r.apply(resize(T0, 16, 16));
        r.apply(delta(T0, row(4, A)));
        r.finish(T0 + 2001);
        expect(r.ledger.holderOf(0, 1)).toBe(A);

        r.apply(resize(T0 + 2100, 4, 4));
        r.finish(T0 + 2501);
        expect(r.ledger.holderOf(0, 1)).toBeNull();
    });

    it("skips a pixel outside the declared window", () => {
        const r = replay();

        r.apply(resize(T0, 4, 4));
        r.apply(delta(T0, row(5, A)));
        r.finish(T0 + 2001);

        expect(r.ledger.holderOf(0, 1)).toBeNull();
    });

    /* What the live season would have computed from the same placements:
     * a ledger written at each placement's own time and sampled at the same
     * instants. They agree because a pixel painted over within a flush
     * window never matured either way. */
    it("agrees with a ledger fed live", () => {
        const r = replay();
        const live = new TerritoryLedger(RULES, (m) => m.tag);
        const pixels = new Map<number, PixelMeta>();
        const window = { minX: 0, minY: 0, width: 16, height: 16 };

        r.apply(resize(T0, 16, 16));

        let instant = Math.ceil(T0 / RULES.sampleMs) * RULES.sampleMs;
        const sampleLive = (until: number) => {
            for (; instant < until; instant += RULES.sampleMs) {
                live.advance(instant);
                live.sample(window);
            }
        };

        // Flush windows of 200ms, each painting a row - A first, B on top.
        const flushes = [
            { at: T0 + 200, y: 0, tag: A },
            { at: T0 + 400, y: 1, tag: A },
            { at: T0 + 3000, y: 0, tag: B },
            { at: T0 + 3200, y: 2, tag: B },
            { at: T0 + 3400, y: 3, tag: B },
        ];

        for (const flush of flushes) {
            const painted = flush.at - 150;
            sampleLive(painted);

            for (const p of row(flush.y, flush.tag)) {
                const key = pack(p.x, p.y);
                const next = { ...p, author: 1n, placedAt: painted };
                live.write(key, pixels.get(key), next);
                pixels.set(key, next);
            }

            r.apply(
                delta(
                    flush.at,
                    row(flush.y, flush.tag).map((p) => ({ ...p, offset: 150 })),
                ),
            );
        }

        sampleLive(T0 + 6000);
        r.finish(T0 + 6000);

        expect(r.ledger.holderOf(0, 0)).toBe(live.holderOf(0, 0));
        expect(r.ledger.holderOf(0, 0)).toBe(B);
        expect(r.ledger.scoreboard()).toEqual(live.scoreboard());
    });
});
