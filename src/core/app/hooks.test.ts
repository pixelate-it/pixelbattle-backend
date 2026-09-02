import { describe, expect, test } from "bun:test";
import { normalize } from "./hooks";

describe("normalize", () => {
    test("renders a Date as epoch ms", () => {
        const at = new Date("2026-07-26T12:00:00.000Z");

        expect(normalize(at)).toBe(at.getTime());
    });

    test("leaves primitives and null alone", () => {
        expect(normalize(null)).toBeNull();
        expect(normalize(42)).toBe(42);
        expect(normalize("x")).toBe("x");
    });

    /**
     * The bug this guards: the old implementation wrote the rendered value
     * back into the object it was handed, which is often the exact row
     * `BaseRepository` just cached rather than a copy made for the response.
     * A second reader hitting that cache entry within the TTL would then see
     * a `Date` field already turned into a `number`.
     */
    test("does not mutate the object it is handed", () => {
        const at = new Date("2026-07-26T12:00:00.000Z");
        const original = { until: at, nested: { revokedAt: at } };

        const result = normalize(original);

        expect(result).toEqual({
            until: at.getTime(),
            nested: { revokedAt: at.getTime() },
        });
        // The source object - what a cache would still be holding - is
        // untouched: still real Date instances, not epoch numbers.
        expect(original.until).toBeInstanceOf(Date);
        expect(original.nested.revokedAt).toBeInstanceOf(Date);
    });

    test("does not mutate an array it is handed", () => {
        const at = new Date("2026-07-26T12:00:00.000Z");
        const original = [{ until: at }];

        const result = normalize(original);

        expect(result).toEqual([{ until: at.getTime() }]);
        expect(original[0]!.until).toBeInstanceOf(Date);
    });

    test("returns a different array reference than it was given", () => {
        const original = [1, 2, 3];

        expect(normalize(original)).not.toBe(original);
    });
});
