import { describe, expect, test } from "bun:test";
import { toJsonb, toJsonbOrNull } from "./jsonb";

describe("toJsonb", () => {
    test("stringifies an array as a JSON array", () => {
        expect(toJsonb([1, 2, 3])).toBe("[1,2,3]");
    });

    test("stringifies an empty array as [], not {}", () => {
        // The exact bug this exists to prevent: `pg` binds a bare empty
        // array parameter as the Postgres array literal `{}`, which a jsonb
        // column accepts as a valid-but-wrong empty object.
        expect(toJsonb([])).toBe("[]");
    });

    test("stringifies an object", () => {
        expect(toJsonb({ a: 1 })).toBe('{"a":1}');
    });
});

describe("toJsonbOrNull", () => {
    test("passes null through as null", () => {
        expect(toJsonbOrNull(null)).toBeNull();
    });

    test("passes undefined through as null", () => {
        expect(toJsonbOrNull(undefined)).toBeNull();
    });

    test("stringifies a present value", () => {
        expect(toJsonbOrNull({ a: 1 })).toBe('{"a":1}');
    });
});
