import { describe, expect, test } from "bun:test";
import {
    fitUsername,
    suffixUsername,
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
} from "./username";

describe("fitUsername", () => {
    test("leaves a name that already fits alone", () => {
        expect(fitUsername("mirdukkkkk")).toBe("mirdukkkkk");
    });

    /* A provider's name is never validated on the way in - Discord alone allows
     * twice this - and a stored name over the limit is one its owner can never
     * re-enter, since every PATCH they send is refused for length. */
    test("cuts a provider name down to the limit", () => {
        const fitted = fitUsername("a".repeat(USERNAME_MAX_LENGTH + 10));

        expect(fitted).toHaveLength(USERNAME_MAX_LENGTH);
    });

    test("never returns something shorter than the minimum", () => {
        expect(fitUsername("  ").length).toBeGreaterThanOrEqual(
            USERNAME_MIN_LENGTH,
        );
    });

    test("drops the whitespace a cut can leave behind", () => {
        expect(fitUsername("  spaced out  ")).toBe("spaced out");
        // The cut lands on the space at index 15.
        expect(fitUsername(`${"a".repeat(15)} tail`)).toBe("a".repeat(15));
    });
});

describe("suffixUsername", () => {
    /* The collision retry used to append to the full name, which is how a
     * 16-character one came back 20 characters long. */
    test("trims the base to make room rather than overflowing", () => {
        const suffixed = suffixUsername(
            "b".repeat(USERNAME_MAX_LENGTH),
            "4821",
        );

        expect(suffixed).toHaveLength(USERNAME_MAX_LENGTH);
        expect(suffixed.endsWith("4821")).toBe(true);
    });

    test("leaves a short base intact", () => {
        expect(suffixUsername("bob", "7")).toBe("bob7");
    });
});
