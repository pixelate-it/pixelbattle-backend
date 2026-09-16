import { config } from "@core/config";

export const TIMEOUT = 10_000;

export interface DifficultySignals {
    onlineCount: number;
    // Both of these describe the connecting address, not the server: the cost
    // of connecting is raised for the address that is misbehaving, never for
    // everyone else on the strength of someone else's record.
    ipConnectionCount: number;
    /**
     * Lockouts this address has served recently (`EscalatingLockout.lockoutTier`).
     *
     * Deliberately not its strike count. Strikes are wiped the moment they arm
     * a lockout, so they only ever describe the ramp up to a first one - an
     * address that was locked out, waited it out and came straight back reads
     * as spotless by that measure, which is precisely the address worth
     * charging more. The tier survives that reset and decays only after the
     * address has been quiet for a full violation window.
     */
    recentLockouts: number;
}

export function getDifficulty(signals: DifficultySignals): number {
    const { pow } = config.security;
    let difficulty = pow.baseDifficulty;

    if (signals.onlineCount > pow.highLoadOnlineThreshold) difficulty += 1;
    if (signals.ipConnectionCount >= pow.highLoadIpConnectionThreshold)
        difficulty += 1;
    if (signals.recentLockouts >= pow.lockoutTierThreshold) difficulty += 1;

    /* Floored at 0: a misconfigured negative `baseDifficulty` or
     * `maxDifficulty` must read the same as a difficulty of zero (no work
     * required), not as a value `check()` cannot even evaluate. */
    return Math.max(0, Math.min(difficulty, pow.maxDifficulty));
}

/**
 * Whether the configured tier threshold makes the surcharge unconditional.
 *
 * A tier of 0 is what every address that has never been locked out reports,
 * so a threshold at or below it charges everybody the higher difficulty
 * forever - which is `POW_BASE_DIFFICULTY` wearing a disguise. Reported at
 * boot rather than clamped: quietly reinterpreting a deployment's config is
 * the worse surprise.
 */
export function tierThresholdIsUnconditional(threshold: number): boolean {
    // `<= 0` alone misses `NaN`: every comparison against it is `false`, so a
    // non-numeric env value would slip past this guard silently instead of
    // being reported the way a literal `0` already is.
    return !Number.isFinite(threshold) || threshold <= 0;
}

/**
 * Whether the configured difficulty asks for no work at all.
 *
 * `check()` compares a digest against `difficulty` leading zero nibbles, and
 * every digest has zero of them - so at 0 any nonce passes, including one the
 * client never hashed anything to find (`pow.test.ts` pins exactly that). The
 * handshake is then switched off: a reasonable thing to want on a laptop, and
 * never a thing to arrive at by accident on a deployment that believes it has
 * a proof of work in front of its socket.
 *
 * `maxDifficulty` counts as much as the base, because `getDifficulty` caps
 * against it - a zero there overrides whatever the base was set to.
 *
 * Reported at boot rather than clamped, for the same reason
 * `tierThresholdIsUnconditional` is: quietly reinterpreting a deployment's own
 * configuration is the worse surprise.
 */
export function difficultyIsFree(base: number, max: number): boolean {
    // Same `NaN` blind spot as `tierThresholdIsUnconditional`: `Math.min`
    // with a non-finite operand still compares `<= 0` as `false`, so a
    // non-numeric env value would accept any nonce with no boot warning.
    if (!Number.isFinite(base) || !Number.isFinite(max)) return true;
    return Math.min(base, max) <= 0;
}

export function check(
    challenge: string,
    nonce: string,
    difficulty: number,
): boolean {
    const hasher = new Bun.CryptoHasher("sha256");
    const hash = hasher.update(challenge).update(nonce).digest("hex");

    /* Clamped defensively, not just trusted to arrive non-negative:
     * `String.repeat` throws on a negative count, and a negative difficulty
     * (a misconfigured `POW_BASE_DIFFICULTY`/`POW_MAX_DIFFICULTY`, however
     * `getDifficulty` is meant to prevent it) must fail open the same way a
     * difficulty of 0 does, not throw and refuse every handshake outright. */
    return hash.startsWith("0".repeat(Math.max(0, difficulty)));
}

export function generate() {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
        "hex",
    );
}
