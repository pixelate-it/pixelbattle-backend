import { describe, expect, test } from "bun:test";
import { escapeLike } from "./escape-like";

describe("escapeLike", () => {
    test("escapes % so it can't act as a wildcard", () => {
        expect(escapeLike("50% off")).toBe("50\\% off");
    });

    test("escapes _ so it can't act as a single-character wildcard", () => {
        expect(escapeLike("a_b")).toBe("a\\_b");
    });

    test("escapes a literal backslash, the escape character itself", () => {
        expect(escapeLike("a\\b")).toBe("a\\\\b");
    });

    test("leaves ordinary characters, including regex metacharacters, untouched", () => {
        /* LIKE has none of regex's special characters - `.`, `*`, `(a+)+$`
         * and the like are all literal to it, so escaping them would be
         * both unnecessary and wrong. */
        expect(escapeLike("(a+)+$.*")).toBe("(a+)+$.*");
    });
});
