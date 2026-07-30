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

    return Math.min(difficulty, pow.maxDifficulty);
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
    return threshold <= 0;
}

export function check(
    challenge: string,
    nonce: string,
    difficulty: number,
): boolean {
    const hasher = new Bun.CryptoHasher("sha256");
    const hash = hasher.update(challenge).update(nonce).digest("hex");

    return hash.startsWith("0".repeat(difficulty));
}

export function generate() {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
        "hex",
    );
}
