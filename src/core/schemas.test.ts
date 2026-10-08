import { describe, expect, test } from "bun:test";
import { BIGINT_MAX, notAbovePattern, SNOWFLAKE_PARAM } from "./schemas";

describe("SNOWFLAKE_PARAM", () => {
    const accepts = (id: string) =>
        id.length >= SNOWFLAKE_PARAM.minLength &&
        id.length <= SNOWFLAKE_PARAM.maxLength &&
        new RegExp(SNOWFLAKE_PARAM.pattern).test(id);

    test("takes every id a bigint column can hold", () => {
        expect(accepts("1000000000000000")).toBe(true);
        expect(accepts("1234567890123456789")).toBe(true);
        expect(accepts("9223372036854775806")).toBe(true);
        expect(accepts(BIGINT_MAX)).toBe(true);
    });

    /* Regression: `maxLength: 20` let these through to Postgres, which
     * refused them as a 500. */
    test("refuses one it cannot", () => {
        expect(accepts("9223372036854775808")).toBe(false);
        expect(accepts("9300000000000000000")).toBe(false);
        expect(accepts("9999999999999999999")).toBe(false);
        expect(accepts("10000000000000000000")).toBe(false);
    });

    test("refuses what is not a decimal id", () => {
        expect(accepts("0123456789012345")).toBe(false);
        expect(accepts("12345678901234a6")).toBe(false);
        expect(accepts("123")).toBe(false);
    });
});

describe("notAbovePattern", () => {
    /* Small enough to check every number against the comparison it spells. */
    test("matches exactly the numbers up to its bound", () => {
        for (const max of ["305", "999", "100", "120"]) {
            const pattern = new RegExp(notAbovePattern(max, 1));

            for (let n = 0; n <= 1200; n++)
                expect([max, n, pattern.test(String(n))]).toEqual([
                    max,
                    n,
                    n >= 1 && n <= Number(max),
                ]);
        }
    });
});
