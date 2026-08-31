import { describe, expect, test } from "bun:test";
import { isDuplicateKeyError } from "./errors";

describe("isDuplicateKeyError", () => {
    test("recognizes a bare unique_violation", () => {
        expect(isDuplicateKeyError({ code: "23505" })).toBe(true);
    });

    test("rejects any other error code", () => {
        expect(isDuplicateKeyError({ code: "23503" })).toBe(false);
        expect(isDuplicateKeyError(new Error("boom"))).toBe(false);
        expect(isDuplicateKeyError(null)).toBe(false);
    });

    test("matches a specific constraint when named", () => {
        expect(
            isDuplicateKeyError(
                { code: "23505", constraint: "users_username_ci_uidx" },
                "users_username_ci_uidx",
            ),
        ).toBe(true);
    });

    test("rejects a unique_violation on a different constraint", () => {
        expect(
            isDuplicateKeyError(
                { code: "23505", constraint: "some_other_uidx" },
                "users_username_ci_uidx",
            ),
        ).toBe(false);
    });
});
