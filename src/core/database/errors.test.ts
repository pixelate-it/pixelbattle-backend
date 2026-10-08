import { describe, expect, test } from "bun:test";
import { isDuplicateKeyError, isTransientDatabaseError } from "./errors";

describe("isTransientDatabaseError", () => {
    test("recognizes an outage or a timeout", () => {
        for (const code of ["08006", "57014", "57P01", "53300", "40P01"])
            expect(isTransientDatabaseError({ code })).toBe(true);
        expect(isTransientDatabaseError({ code: "ECONNREFUSED" })).toBe(true);
        expect(
            isTransientDatabaseError(
                new Error("Connection terminated unexpectedly"),
            ),
        ).toBe(true);
        expect(
            isTransientDatabaseError(
                new Error(
                    "Client has encountered a connection error and is not queryable",
                ),
            ),
        ).toBe(true);
    });

    test("does not excuse a query that is itself wrong", () => {
        expect(isTransientDatabaseError({ code: "23505" })).toBe(false);
        expect(isTransientDatabaseError({ code: "42703" })).toBe(false);
        expect(isTransientDatabaseError(new Error("boom"))).toBe(false);
        expect(isTransientDatabaseError(null)).toBe(false);
    });
});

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
