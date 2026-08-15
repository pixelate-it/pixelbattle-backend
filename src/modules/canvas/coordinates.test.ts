import { describe, it, expect } from "bun:test";
import {
    COORDINATE_LIMIT,
    pack,
    unpack,
    unpackX,
    unpackY,
} from "./coordinates";

describe("pack / unpack", () => {
    it("round-trips the origin and its neighbours", () => {
        for (const [x, y] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [-1, 0],
            [0, -1],
            [-1, -1],
        ] as const) {
            const key = pack(x, y);
            expect([unpackX(key), unpackY(key)]).toEqual([x, y]);
        }
    });

    /* The whole point of the exercise: art painted into space added on the
     * left or top is at negative coordinates, and that is ordinary. */
    it("round-trips deeply negative coordinates", () => {
        for (const [x, y] of [
            [-4096, -4096],
            [-1, -32768],
            [-32768, 32767],
        ] as const) {
            expect(unpack(pack(x, y))).toEqual({ x, y });
        }
    });

    it("round-trips the corners of the packable space", () => {
        const low = -COORDINATE_LIMIT;
        const high = COORDINATE_LIMIT - 1;

        for (const [x, y] of [
            [low, low],
            [low, high],
            [high, low],
            [high, high],
        ] as const) {
            expect(unpack(pack(x, y))).toEqual({ x, y });
        }
    });

    /* A key is a uint32 by construction, which is what makes it cheap as a Map
     * key and storable in a typed array if that is ever wanted. */
    it("stays inside a uint32", () => {
        const most = pack(COORDINATE_LIMIT - 1, COORDINATE_LIMIT - 1);

        expect(most).toBe(0xffffffff);
        expect(pack(-COORDINATE_LIMIT, -COORDINATE_LIMIT)).toBe(0);
    });

    it("gives every coordinate its own key", () => {
        const seen = new Set<number>();

        for (let y = -3; y <= 3; y++)
            for (let x = -3; x <= 3; x++) seen.add(pack(x, y));

        expect(seen.size).toBe(49);
    });

    /* Refused rather than wrapped: a wrapped key lands on another pixel, and
     * painting the wrong pixel is the kind of wrong that never gets reported
     * as a bug, only as "the canvas looks odd". */
    it("refuses a coordinate it cannot pack", () => {
        expect(() => pack(COORDINATE_LIMIT, 0)).toThrow(RangeError);
        expect(() => pack(0, COORDINATE_LIMIT)).toThrow(RangeError);
        expect(() => pack(-COORDINATE_LIMIT - 1, 0)).toThrow(RangeError);
        expect(() => pack(0, -COORDINATE_LIMIT - 1)).toThrow(RangeError);
    });

    it("refuses a coordinate that is not a whole number", () => {
        expect(() => pack(1.5, 0)).toThrow(RangeError);
        expect(() => pack(0, NaN)).toThrow(RangeError);
    });
});
