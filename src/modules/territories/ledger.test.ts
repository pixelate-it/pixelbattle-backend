import { describe, it, expect } from "bun:test";
import { pack, type PixelMeta } from "@modules/canvas";
import { standingFrom, TerritoryLedger, type TerritoryRules } from "./ledger";

const RULES: TerritoryRules = {
    sectorSize: 4,
    maturityMs: 1000,
    holdShare: 0.25,
    sampleMs: 60_000,
    transferWindowMs: 0,
};

// A 4x4 sector is 16 pixels; 0.25 of it is 4.
const WINDOW = { minX: 0, minY: 0, width: 16, height: 16 };

const T0 = 1_700_000_000_000;
const A = 1n;
const B = 2n;

function meta(
    x: number,
    y: number,
    tag: bigint | null,
    placedAt: number | null,
    author: bigint | null = 100n,
): PixelMeta {
    return { x, y, tag, author, placedAt };
}

function ledger() {
    return new TerritoryLedger(RULES, (m) => m.tag);
}

/** Paints `n` pixels of one tag into row `y` of sector (0, 0)'s neighbourhood. */
function paint(
    l: TerritoryLedger,
    pixels: Map<number, PixelMeta>,
    tag: bigint,
    at: number,
    coords: [number, number][],
) {
    for (const [x, y] of coords) {
        const key = pack(x, y);
        const next = meta(x, y, tag, at);
        l.write(key, pixels.get(key), next);
        pixels.set(key, next);
    }
}

const ROW0: [number, number][] = [
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
];

describe("TerritoryLedger", () => {
    it("does not count a pixel before it matures", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);

        l.advance(T0 + 999);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBeNull();

        l.advance(T0 + 1000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(A);
    });

    it("never counts a pixel painted over before it matured", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);
        // B floods the same pixels half way through A's maturity.
        paint(l, pixels, B, T0 + 500, ROW0);

        l.advance(T0 + 1000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBeNull();

        l.advance(T0 + 1500);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(B);
    });

    it("takes back a mature pixel when it is painted over", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);
        l.advance(T0 + 1000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(A);

        // One of A's four goes: under the 25% bar, and B's is not mature yet.
        paint(l, pixels, B, T0 + 2000, [[0, 0]]);
        l.advance(T0 + 2000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBeNull();
    });

    it("counts a pixel with no time at once", () => {
        const l = ledger();

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, A, null));

        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(A);
    });

    it("ignores pixels the eligibility rule refuses", () => {
        const l = new TerritoryLedger(RULES, (m) =>
            m.author === 0n ? null : m.tag,
        );

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, A, null, 0n));
        l.write(pack(0, 1), undefined, meta(0, 1, null, null));

        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBeNull();
    });

    it("needs the share, not only the lead", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0.slice(0, 3));
        l.advance(T0 + 1000);
        l.sample(WINDOW);

        expect(l.holderOf(0, 0)).toBeNull();
    });

    it("keeps the sector with the holder on a tie", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);
        l.advance(T0 + 1000);
        l.sample(WINDOW);

        paint(l, pixels, B, T0 + 1000, [
            [0, 1],
            [1, 1],
            [2, 1],
            [3, 1],
        ]);
        l.advance(T0 + 2000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(A);

        paint(l, pixels, B, T0 + 2000, [[0, 2]]);
        l.advance(T0 + 3000);
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(B);
    });

    /* Not lower id by accident of Map order: B is inserted first. */
    it("breaks a tie between two challengers by the lower id", () => {
        const l = ledger();

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, B, null));
        for (const [x, y] of ROW0)
            l.write(pack(x, y + 1), undefined, meta(x, y + 1, A, null));

        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBe(A);
    });

    it("lets an edge sector be held on the part the canvas covers", () => {
        const l = ledger();
        // The canvas ends two columns into sector (0, 0): 2x4 = 8 pixels.
        const window = { minX: -10, minY: 0, width: 12, height: 4 };

        l.write(pack(0, 0), undefined, meta(0, 0, A, null));
        l.write(pack(1, 0), undefined, meta(1, 0, A, null));

        l.sample(window);
        expect(l.holderOf(0, 0)).toBe(A);

        // The same two pixels are under 25% of a whole sector.
        l.sample(WINDOW);
        expect(l.holderOf(0, 0)).toBeNull();
    });

    it("places negative coordinates in negative sectors", () => {
        const l = ledger();
        const window = { minX: -8, minY: -8, width: 16, height: 16 };

        for (const x of [-4, -3, -2, -1])
            l.write(pack(x, -1), undefined, meta(x, -1, A, null));

        l.sample(window);
        expect(l.holderOf(-1, -1)).toBe(A);
        expect(l.holderOf(0, 0)).toBeNull();
    });

    it("pays the square root of the sectors held, per minute", () => {
        const l = ledger();

        // Four whole sectors.
        for (const [sx, sy] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1],
        ] as const)
            for (let i = 0; i < 4; i++) {
                const x = sx * 4 + i;
                const y = sy * 4;
                l.write(pack(x, y), undefined, meta(x, y, A, null));
            }

        l.sample(WINDOW);
        l.sample(WINDOW);

        expect(l.scoreboard().get(A)).toEqual({
            score: 4, // √4 per sample, two one-minute samples
            peakSectors: 4,
            sectors: 4,
        });
    });

    it("stops a disbanded tag holding anything", () => {
        const l = ledger();

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, A, null));

        l.sample(WINDOW, (tag) => tag !== A);
        expect(l.holderOf(0, 0)).toBeNull();
        expect(l.scoreboard().get(A)).toBeUndefined();
    });

    it("holds a disbanded tag to nothing from its disband on", () => {
        const active = standingFrom(new Map([[A, T0 + 500]]));

        expect(active(A, T0)).toBe(true);
        expect(active(A, T0 + 500)).toBe(false);
        expect(active(B, T0 + 500)).toBe(true);
    });

    it("drops the holder of a sector whose pixels are all gone", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);
        l.advance(T0 + 1000);
        l.sample(WINDOW);

        for (const [x, y] of ROW0) l.write(pack(x, y), pixels.get(pack(x, y)));
        l.sample(WINDOW);

        expect(l.holderOf(0, 0)).toBeNull();
        expect(l.scoreboard().get(A)!.sectors).toBe(0);
    });

    it("reports the holder and the strongest challenger", () => {
        const l = ledger();

        for (const [x, y] of ROW0) {
            l.write(pack(x, y), undefined, meta(x, y, A, null));
            l.write(pack(x, y + 1), undefined, meta(x, y + 1, A, null));
        }
        for (const [x, y] of ROW0)
            l.write(pack(x, y + 2), undefined, meta(x, y + 2, B, null));

        l.sample(WINDOW);

        expect([...l.sectors(WINDOW)]).toEqual([
            {
                x: 0,
                y: 0,
                holder: A,
                share: 0.5,
                challenger: B,
                challengerShare: 0.25,
            },
        ]);
    });

    /* The two callers - live writes and a replay - must agree. A replay is
     * this ledger rebuilt from the canvas at some instant, so the incremental
     * path has to land exactly where a rebuild would. */
    it("agrees with a rebuild after an arbitrary history", () => {
        let seed = 42;
        const random = () => {
            seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
            return seed / 2 ** 31;
        };

        const live = ledger();
        const pixels = new Map<number, PixelMeta>();
        let now = T0;

        for (let step = 0; step < 5000; step++) {
            now += Math.floor(random() * 50);

            const x = Math.floor(random() * 16);
            const y = Math.floor(random() * 16);
            const tag = [A, B, 3n][Math.floor(random() * 3)]!;
            const key = pack(x, y);
            const next = meta(x, y, tag, now);

            live.write(key, pixels.get(key), next);
            pixels.set(key, next);

            if (step % 97 === 0) live.advance(now);
        }

        live.advance(now);
        live.sample(WINDOW);

        const rebuilt = ledger();
        rebuilt.rebuild(pixels, -Infinity);
        rebuilt.advance(now);
        rebuilt.sample(WINDOW);

        expect([...live.sectors(WINDOW)].sort(bySector)).toEqual(
            [...rebuilt.sectors(WINDOW)].sort(bySector),
        );
    });

    it("keeps scores across a rebuild and loses them on clear", () => {
        const l = ledger();

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, A, null));
        l.sample(WINDOW);

        l.rebuild([], T0);
        expect(l.scoreboard().get(A)!.score).toBe(1);

        l.clear();
        expect(l.scoreboard().size).toBe(0);
    });

    /* What the live season broadcasts: the sectors that moved, nothing else. */
    it("returns only the sectors whose holder changed", () => {
        const l = ledger();
        const pixels = new Map<number, PixelMeta>();

        paint(l, pixels, A, T0, ROW0);
        l.advance(T0 + 1000);
        expect(l.sample(WINDOW)).toEqual([{ x: 0, y: 0, holder: A }]);

        // Nothing moved.
        expect(l.sample(WINDOW)).toEqual([]);

        // A loses it below the bar: reported as nobody's.
        paint(l, pixels, B, T0 + 2000, [[0, 0]]);
        l.advance(T0 + 2000);
        expect(l.sample(WINDOW)).toEqual([{ x: 0, y: 0, holder: null }]);
    });

    it("settles holders without paying when asked to", () => {
        const l = ledger();

        for (const [x, y] of ROW0)
            l.write(pack(x, y), undefined, meta(x, y, A, null));

        l.sample(WINDOW, undefined, false);

        expect(l.holderOf(0, 0)).toBe(A);
        expect(l.scoreboard().size).toBe(0);
    });
});

function bySector(a: { x: number; y: number }, b: { x: number; y: number }) {
    return a.y - b.y || a.x - b.x;
}
