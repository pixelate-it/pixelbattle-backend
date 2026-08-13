import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { cooldownUntil, placementCooldown } from "./cooldown";

/* Non-zero on purpose: setSystemTime(new Date(0)) does not actually engage
 * Bun's fake clock. */
const BASE = 1_700_000_000_000;

afterEach(() => setSystemTime());

describe("cooldownUntil", () => {
    test("reports the deadline a user is still waiting on", () => {
        setSystemTime(new Date(BASE));
        placementCooldown.set(1n, 15000);

        expect(cooldownUntil(1n)).toBe(BASE + 15000);
    });

    test("reports nothing for a user who has never placed", () => {
        setSystemTime(new Date(BASE));

        expect(cooldownUntil(404n)).toBeUndefined();
    });

    /**
     * The reason this helper exists rather than a bare `get()`. Entries are
     * swept on an interval, so a deadline that has passed is still in the map -
     * and handing it to a client would have it show a countdown that is already
     * over, or worse, a negative one.
     */
    test("reports nothing once the deadline has passed, before the sweep", () => {
        setSystemTime(new Date(BASE));
        placementCooldown.set(2n, 15000);

        setSystemTime(new Date(BASE + 15001));

        expect(placementCooldown.get(2n)).toBe(BASE + 15000);
        expect(cooldownUntil(2n)).toBeUndefined();
    });
});
