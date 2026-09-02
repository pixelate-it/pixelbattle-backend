export class Cooldown<K> {
    private map = new Map<K, number>();

    constructor(private interval = 60000) {
        setInterval(() => this.cleanup(), this.interval);
    }

    set(key: K, duration: number) {
        return this.map.set(key, Date.now() + duration);
    }

    get(key: K) {
        return this.map.get(key);
    }

    has(key: K) {
        return this.map.has(key) && this.map.get(key)! > Date.now();
    }

    private cleanup() {
        const now = Date.now();
        for (const [key, until] of this.map.entries()) {
            if (until < now) {
                this.map.delete(key);
            }
        }
    }
}

export interface EscalatingLockoutOptions {
    strikesBeforeLockout: number;
    baseDurationMs: number;
    multiplier: number;
    maxDurationMs: number;
    violationWindowMs: number;
}

// Returned by `recordViolation` only on the violation that actually arms a
// lockout - the transition worth alerting on, as opposed to the sub-threshold
// violations that return null. `tier` is 1-based (1 = first lockout, 2 = the
// next lockout served after that one expired, ...).
export interface LockoutTransition {
    tier: number;
    durationMs: number;
}

interface StrikeRecord {
    // Timestamps of the strikes still inside the rolling window. A real
    // sliding window, not a fixed one: an old strike ages out on its own
    // schedule instead of living as long as the newest one keeps the window
    // alive, so a long session cannot accumulate strikes indefinitely.
    strikes: number[];
    // Lockouts this key has actually served recently - what the escalation
    // curve is indexed on.
    tier: number;
    lastSeen: number;
}

export class EscalatingLockout<K> {
    private records = new Map<K, StrikeRecord>();
    private lockouts: Cooldown<K>;

    constructor(private opts: EscalatingLockoutOptions) {
        this.lockouts = new Cooldown<K>(60_000);
        setInterval(() => this.sweep(), opts.violationWindowMs);
    }

    recordViolation(key: K): LockoutTransition | null {
        // Whatever the caller just caught happened behind a door that is
        // already shut. Clients retry - the frontend reconnects up to ten
        // times - and counting those retries is how a five-second lockout
        // used to escalate itself into the thirty-second cap without the
        // client ever doing anything new.
        if (this.isLockedOut(key)) return null;

        const now = Date.now();
        const record = this.records.get(key) ?? {
            strikes: [],
            tier: 0,
            lastSeen: now,
        };

        this.records.set(key, record);
        record.lastSeen = now;
        record.strikes = record.strikes.filter(
            (at) => now - at <= this.opts.violationWindowMs,
        );
        record.strikes.push(now);

        if (record.strikes.length < this.opts.strikesBeforeLockout) return null;

        const duration = Math.min(
            this.opts.baseDurationMs * this.opts.multiplier ** record.tier,
            this.opts.maxDurationMs,
        );

        this.lockouts.set(key, duration);
        record.tier++;
        // The strikes have been paid for by this lockout - the next one has to
        // be earned from scratch.
        record.strikes = [];

        return { tier: record.tier, durationMs: duration };
    }

    isLockedOut(key: K): boolean {
        return this.lockouts.has(key);
    }

    remainingLockoutMs(key: K): number {
        const until = this.lockouts.get(key);
        return until ? Math.max(0, until - Date.now()) : 0;
    }

    // Strikes this one key has inside the window. Per-key on purpose: one
    // abusive address must not be able to speak for anybody else.
    activeViolationCount(key: K): number {
        const now = Date.now();
        const record = this.records.get(key);
        if (!record) return 0;

        return record.strikes.filter(
            (at) => now - at <= this.opts.violationWindowMs,
        ).length;
    }

    /**
     * Lockouts this key has actually served recently - 0 for a key that has
     * never been locked out.
     *
     * Unlike the strike count this survives arming a lockout, which wipes the
     * strikes: an address that gets locked out, sits it out and comes back
     * still reads as a repeat offender here. That makes it the honest input
     * for pricing a reconnection, where the strike count only ever describes
     * the ramp up to a first lockout. It decays with the record itself, once
     * the key has gone a full `violationWindowMs` without a new violation.
     */
    lockoutTier(key: K): number {
        return this.records.get(key)?.tier ?? 0;
    }

    private sweep(): void {
        const now = Date.now();
        for (const [key, record] of this.records) {
            // Keep the record (and with it the escalation tier) while the key
            // is serving a lockout, so waiting one out is not a way to reset
            // the curve back to baseDurationMs.
            //
            // lastSeen is stamped once, when the lockout begins - so a tier
            // whose own duration outlasts violationWindowMs (multiplier^tier
            // grows past it eventually) would otherwise already read as
            // stale the instant the lockout expires, deleting the record -
            // and with it the tier - on the very next sweep. Refreshing it
            // here instead makes the quiet window start counting from when
            // the key actually goes free, which is what lockoutTier's own
            // contract promises.
            if (this.isLockedOut(key)) {
                record.lastSeen = now;
                continue;
            }
            if (now - record.lastSeen > this.opts.violationWindowMs) {
                this.records.delete(key);
            }
        }
    }
}
