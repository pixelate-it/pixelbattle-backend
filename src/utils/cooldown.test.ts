import { describe, it, expect, afterEach } from "bun:test";
import { setSystemTime } from "bun:test";
import { Cooldown, EscalatingLockout } from "./cooldown";

// A real (non-zero) epoch base - setSystemTime(new Date(0)) doesn't actually
// engage fake time in Bun, so tests must never anchor on epoch 0.
const BASE = 1_700_000_000_000;

afterEach(() => setSystemTime());

describe("Cooldown", () => {
    it("has() is true immediately after set() and false once the duration elapses", () => {
        const cooldown = new Cooldown<string>();
        setSystemTime(new Date(BASE));

        cooldown.set("a", 500);
        expect(cooldown.has("a")).toBe(true);
        expect(cooldown.get("a")).toBe(BASE + 500);

        setSystemTime(new Date(BASE + 499));
        expect(cooldown.has("a")).toBe(true);

        setSystemTime(new Date(BASE + 501));
        expect(cooldown.has("a")).toBe(false);
    });

    it("has() is false for a key that was never set", () => {
        const cooldown = new Cooldown<string>();
        expect(cooldown.has("missing")).toBe(false);
        expect(cooldown.get("missing")).toBeUndefined();
    });

    it("tracks keys independently", () => {
        const cooldown = new Cooldown<string>();
        setSystemTime(new Date(BASE));

        cooldown.set("a", 1000);
        expect(cooldown.has("b")).toBe(false);

        setSystemTime(new Date(BASE + 1500));
        expect(cooldown.has("a")).toBe(false);
    });
});

describe("EscalatingLockout", () => {
    const opts = {
        strikesBeforeLockout: 3,
        baseDurationMs: 1000,
        multiplier: 4,
        maxDurationMs: 20_000,
        violationWindowMs: 60_000,
    };

    it("does not lock out before the strike threshold is reached", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.isLockedOut("ip1")).toBe(false);
    });

    it("locks out at the strike threshold for baseDurationMs and clears after it", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        expect(lockout.isLockedOut("ip1")).toBe(true);
        expect(lockout.remainingLockoutMs("ip1")).toBe(1000);

        setSystemTime(new Date(BASE + 999));
        expect(lockout.isLockedOut("ip1")).toBe(true);

        setSystemTime(new Date(BASE + 1001));
        expect(lockout.isLockedOut("ip1")).toBe(false);
    });

    it("escalates duration exponentially on repeat offenses within the window, capped at maxDurationMs", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        // 4th violation (1st past the threshold): duration = base * mult^0
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(1000);

        // 5th violation: duration = base * mult^1 = 4000
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(4000);

        // 6th violation: duration = base * mult^2 = 16000
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(16_000);

        // 7th violation: base * mult^3 = 64000, capped at maxDurationMs
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(20_000);
    });

    it("returns a lockout transition only on the violations that arm or escalate a lockout", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        // Sub-threshold violations report no transition.
        expect(lockout.recordViolation("ip1")).toBeNull();
        expect(lockout.recordViolation("ip1")).toBeNull();

        // Threshold reached: first lockout, tier 1.
        expect(lockout.recordViolation("ip1")).toEqual({
            tier: 1,
            durationMs: 1000,
        });

        // Each further violation escalates a tier with the same duration curve.
        expect(lockout.recordViolation("ip1")).toEqual({
            tier: 2,
            durationMs: 4000,
        });
    });

    it("resets the strike count once the violation window has passed without new violations", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        setSystemTime(new Date(BASE + opts.violationWindowMs + 1));
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        // Only 2 violations within the fresh window - below the threshold.
        expect(lockout.isLockedOut("ip1")).toBe(false);
    });

    it("does not lock out or affect other keys", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        expect(lockout.isLockedOut("ip1")).toBe(true);
        expect(lockout.isLockedOut("ip2")).toBe(false);
    });

    it("activeViolationCount aggregates strikes across all keys within the window", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip2");

        expect(lockout.activeViolationCount()).toBe(3);

        setSystemTime(new Date(BASE + opts.violationWindowMs + 1));
        expect(lockout.activeViolationCount()).toBe(0);
    });
});
