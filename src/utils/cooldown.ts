export class Cooldown<K> {
    private map = new Map<K, number>();
    private sweeper: ReturnType<typeof setInterval>;

    constructor(private interval = 60000) {
        /* Unref'd and kept, both for the same reason: this timer is the only
         * thing an idle `Cooldown` contributes to the event loop, and the
         * instances that matter (`placementCooldown`, `renameCooldown`, the one
         * inside `EscalatingLockout`) are module-level singletons created at
         * import time, outside any plugin's lifecycle. Bare, the handle was
         * unreachable and the process could not exit: `app.close()` returned
         * with the loop still held open, which is a hung container on SIGTERM
         * and a `bun test` file that never finishes. `base.cache.ts` and
         * `base.repository.ts` already unref theirs. */
        this.sweeper = setInterval(() => this.cleanup(), this.interval);
        this.sweeper.unref?.();
    }

    /** Stops the sweep. The map stays readable; nothing prunes it any more. */
    dispose() {
        clearInterval(this.sweeper);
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

    /**
     * Drops a key's cooldown.
     *
     * For undoing a cooldown armed ahead of the work it is meant to follow -
     * `PATCH /tags/:id` arms the rename cooldown in the same turn it checks it,
     * so that two concurrent renames cannot both pass, and has to put it back
     * the way it was if the write then fails.
     */
    delete(key: K) {
        return this.map.delete(key);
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
    private sweeper: ReturnType<typeof setInterval>;

    constructor(private opts: EscalatingLockoutOptions) {
        this.lockouts = new Cooldown<K>(60_000);

        // See Cooldown's own constructor: two timers per instance, neither of
        // which anything could reach to stop.
        this.sweeper = setInterval(() => this.sweep(), opts.violationWindowMs);
        this.sweeper.unref?.();
    }

    /** Stops both sweeps - this one's and the `Cooldown` it owns. */
    dispose() {
        clearInterval(this.sweeper);
        this.lockouts.dispose();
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

    /**
     * The absolute instant `key`'s current lockout expires, or `undefined`
     * if it is not locked out. What a caller persisting a lockout elsewhere
     * (Redis, a file, anything outside this process) needs to write down -
     * `remainingLockoutMs` answers "how much longer", which is already stale
     * by the time it reaches storage and stale again by the time it is read
     * back.
     */
    lockoutUntil(key: K): number | undefined {
        return this.lockouts.get(key);
    }

    /**
     * Re-establishes a lockout this key was already serving, from state read
     * back from outside this process rather than from a violation recorded
     * here. `until` in the past is silently a no-op - nothing to restore.
     *
     * Deliberately does not touch `strikes`: a restart losing the strikes
     * that were building toward a *future* lockout is the same trade this
     * class already makes for a process that never restarts, once a window
     * passes with no new one (`sweep`). Only a lockout actually being served
     * is worth carrying across a restart - see `EscalatingLockoutOptions`'s
     * caller for why.
     */
    restoreLockout(key: K, until: number, tier: number): void {
        const remaining = until - Date.now();
        if (remaining <= 0) return;

        this.lockouts.set(key, remaining);

        const record = this.records.get(key);
        if (record) {
            record.tier = Math.max(record.tier, tier);
            record.lastSeen = Date.now();
        } else {
            this.records.set(key, { strikes: [], tier, lastSeen: Date.now() });
        }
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
