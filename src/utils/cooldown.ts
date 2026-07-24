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

// Returned by `recordViolation` only on the violation that actually arms or
// escalates a lockout - the transition worth alerting on, as opposed to the
// sub-threshold violations that return null. `tier` is 1-based (1 = first
// lockout, 2 = first escalation, ...).
export interface LockoutTransition {
    tier: number;
    durationMs: number;
}

export class EscalatingLockout<K> {
    private strikes = new Map<K, { count: number; windowStart: number }>();
    private lockouts: Cooldown<K>;

    constructor(private opts: EscalatingLockoutOptions) {
        this.lockouts = new Cooldown<K>(60_000);
        setInterval(() => this.sweep(), opts.violationWindowMs);
    }

    recordViolation(key: K): LockoutTransition | null {
        const now = Date.now();
        const entry = this.strikes.get(key);

        if (!entry || now - entry.windowStart > this.opts.violationWindowMs) {
            this.strikes.set(key, { count: 1, windowStart: now });
            return null;
        }

        entry.count++;

        if (entry.count >= this.opts.strikesBeforeLockout) {
            const strikeIndex = entry.count - this.opts.strikesBeforeLockout;
            const duration = Math.min(
                this.opts.baseDurationMs * this.opts.multiplier ** strikeIndex,
                this.opts.maxDurationMs,
            );
            this.lockouts.set(key, duration);
            return { tier: strikeIndex + 1, durationMs: duration };
        }

        return null;
    }

    isLockedOut(key: K): boolean {
        return this.lockouts.has(key);
    }

    remainingLockoutMs(key: K): number {
        const until = this.lockouts.get(key);
        return until ? Math.max(0, until - Date.now()) : 0;
    }

    activeViolationCount(): number {
        const now = Date.now();
        let total = 0;
        for (const { count, windowStart } of this.strikes.values()) {
            if (now - windowStart <= this.opts.violationWindowMs)
                total += count;
        }
        return total;
    }

    private sweep(): void {
        const now = Date.now();
        for (const [key, entry] of this.strikes) {
            if (now - entry.windowStart > this.opts.violationWindowMs) {
                this.strikes.delete(key);
            }
        }
    }
}
