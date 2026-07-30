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

    it("escalates duration exponentially per lockout served, capped at maxDurationMs", () => {
        const lockout = new EscalatingLockout<string>(opts);
        let now = BASE;

        // Each lockout has to be earned from a fresh set of strikes, and the
        // curve is indexed on lockouts served rather than on raw violations.
        const strikeUntilLocked = () => {
            for (let i = 0; i < opts.strikesBeforeLockout; i++) {
                setSystemTime(new Date(now));
                lockout.recordViolation("ip1");
            }
        };

        strikeUntilLocked();
        expect(lockout.remainingLockoutMs("ip1")).toBe(1000);

        // base * mult^1
        now += 1001;
        strikeUntilLocked();
        expect(lockout.remainingLockoutMs("ip1")).toBe(4000);

        // base * mult^2
        now += 4001;
        strikeUntilLocked();
        expect(lockout.remainingLockoutMs("ip1")).toBe(16_000);

        // base * mult^3 = 64000, capped at maxDurationMs
        now += 16_001;
        strikeUntilLocked();
        expect(lockout.remainingLockoutMs("ip1")).toBe(20_000);
    });

    it("ignores violations recorded while the key is already locked out", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(1000);

        // A client retrying against a shut door must not extend or escalate
        // its own sentence.
        setSystemTime(new Date(BASE + 500));
        for (let i = 0; i < 10; i++)
            expect(lockout.recordViolation("ip1")).toBeNull();

        expect(lockout.remainingLockoutMs("ip1")).toBe(500);
    });

    it("returns a lockout transition only on the violations that arm a lockout", () => {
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

        // The next lockout, once this one has been served, is tier 2.
        setSystemTime(new Date(BASE + 1001));
        expect(lockout.recordViolation("ip1")).toBeNull();
        expect(lockout.recordViolation("ip1")).toBeNull();
        expect(lockout.recordViolation("ip1")).toEqual({
            tier: 2,
            durationMs: 4000,
        });
    });

    it("ages strikes out one by one rather than as a fixed window", () => {
        const lockout = new EscalatingLockout<string>(opts);

        // Two strikes at the very start of the window...
        setSystemTime(new Date(BASE));
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        // ...have both aged out by the time a third arrives, even though
        // violations never stopped arriving in between.
        setSystemTime(new Date(BASE + opts.violationWindowMs / 2));
        lockout.recordViolation("ip1");

        setSystemTime(new Date(BASE + opts.violationWindowMs + 1));
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        expect(lockout.isLockedOut("ip1")).toBe(false);
        expect(lockout.activeViolationCount("ip1")).toBe(2);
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

    it("lockoutTier counts lockouts served, surviving the strike reset", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        expect(lockout.lockoutTier("ip1")).toBe(0);

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.lockoutTier("ip1")).toBe(0);

        // Arming the lockout wipes the strikes, so the strike count goes back
        // to zero - the tier is what still remembers.
        lockout.recordViolation("ip1");
        expect(lockout.activeViolationCount("ip1")).toBe(0);
        expect(lockout.lockoutTier("ip1")).toBe(1);

        // Sitting the lockout out does not clear it either.
        setSystemTime(new Date(BASE + 1001));
        expect(lockout.isLockedOut("ip1")).toBe(false);
        expect(lockout.lockoutTier("ip1")).toBe(1);

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.lockoutTier("ip1")).toBe(2);
    });

    it("lockoutTier is per-key and unset keys read as zero", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");

        expect(lockout.lockoutTier("ip1")).toBe(1);
        expect(lockout.lockoutTier("ip2")).toBe(0);
    });

    it("activeViolationCount counts only the given key's strikes within the window", () => {
        const lockout = new EscalatingLockout<string>(opts);
        setSystemTime(new Date(BASE));

        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip2");

        expect(lockout.activeViolationCount("ip1")).toBe(2);
        expect(lockout.activeViolationCount("ip2")).toBe(1);
        expect(lockout.activeViolationCount("ip3")).toBe(0);

        setSystemTime(new Date(BASE + opts.violationWindowMs + 1));
        expect(lockout.activeViolationCount("ip1")).toBe(0);
    });
});
