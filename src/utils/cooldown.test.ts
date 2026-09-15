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

    // sweep() is private and normally driven by a real setInterval, which
    // setSystemTime does not fire - called directly here the same way
    // GameService's tests reach its private tick().
    const sweep = (lockout: EscalatingLockout<string>) =>
        (lockout as unknown as { sweep(): void }).sweep();

    /**
     * lastSeen used to be stamped once, when a lockout begins. Once a tier's
     * own duration (baseDurationMs * multiplier^tier) outgrows
     * violationWindowMs - here, tier 2's 4000ms past a 3000ms window - the
     * record already looked stale the instant the lockout expired, and the
     * very next sweep deleted it, wiping the tier the lockout was supposed
     * to protect.
     */
    it("does not wipe the tier on the sweep right after a lockout longer than the violation window expires", () => {
        const narrowWindow = { ...opts, violationWindowMs: 3000 };
        const lockout = new EscalatingLockout<string>(narrowWindow);

        setSystemTime(new Date(BASE));
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.lockoutTier("ip1")).toBe(1);

        // Tier 2: baseDurationMs * multiplier^1 = 4000ms, already past the
        // 3000ms violation window.
        setSystemTime(new Date(BASE + 1001));
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        lockout.recordViolation("ip1");
        expect(lockout.remainingLockoutMs("ip1")).toBe(4000);
        expect(lockout.lockoutTier("ip1")).toBe(2);

        // A sweep while still locked out must not touch it.
        setSystemTime(new Date(BASE + 1001 + 2000));
        sweep(lockout);
        expect(lockout.lockoutTier("ip1")).toBe(2);

        // The lockout has just expired (armed at BASE+1001 for 4000ms) - the
        // bug deleted the record on exactly this sweep.
        setSystemTime(new Date(BASE + 1001 + 4001));
        sweep(lockout);
        expect(lockout.lockoutTier("ip1")).toBe(2);

        // A genuinely quiet key still decays, once a full violationWindowMs
        // has passed since the key actually went free.
        setSystemTime(new Date(BASE + 1001 + 4001 + 3001));
        sweep(lockout);
        expect(lockout.lockoutTier("ip1")).toBe(0);
    });

    describe("lockoutUntil / restoreLockout", () => {
        it("lockoutUntil is undefined for a key that isn't locked out", () => {
            const lockout = new EscalatingLockout<string>(opts);
            expect(lockout.lockoutUntil("ip1")).toBeUndefined();
        });

        it("lockoutUntil returns the absolute expiry of an active lockout", () => {
            const lockout = new EscalatingLockout<string>(opts);
            setSystemTime(new Date(BASE));

            lockout.recordViolation("ip1");
            lockout.recordViolation("ip1");
            lockout.recordViolation("ip1");

            expect(lockout.lockoutUntil("ip1")).toBe(BASE + 1000);
        });

        it("restoreLockout re-establishes a lockout from a persisted expiry and tier", () => {
            const lockout = new EscalatingLockout<string>(opts);
            setSystemTime(new Date(BASE));

            // As if this process just booted and read this back from storage:
            // ip1 was mid-lockout, tier 2, for another 5s.
            lockout.restoreLockout("ip1", BASE + 5000, 2);

            expect(lockout.isLockedOut("ip1")).toBe(true);
            expect(lockout.remainingLockoutMs("ip1")).toBe(5000);
            expect(lockout.lockoutTier("ip1")).toBe(2);

            setSystemTime(new Date(BASE + 5001));
            expect(lockout.isLockedOut("ip1")).toBe(false);
        });

        it("restoreLockout is a no-op for an expiry already in the past", () => {
            const lockout = new EscalatingLockout<string>(opts);
            setSystemTime(new Date(BASE));

            lockout.restoreLockout("ip1", BASE - 1, 3);

            expect(lockout.isLockedOut("ip1")).toBe(false);
            expect(lockout.lockoutTier("ip1")).toBe(0);
        });

        it("restoreLockout does not let a lower persisted tier regress a fresher local one", () => {
            const lockout = new EscalatingLockout<string>(opts);
            setSystemTime(new Date(BASE));

            lockout.recordViolation("ip1");
            lockout.recordViolation("ip1");
            lockout.recordViolation("ip1");
            expect(lockout.lockoutTier("ip1")).toBe(1);

            // A stale or duplicate restore naming an older, lower tier must
            // not walk the escalation curve backwards.
            lockout.restoreLockout("ip1", BASE + 5000, 0);
            expect(lockout.lockoutTier("ip1")).toBe(1);
        });
    });
});
