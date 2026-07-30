import { config } from "@core/config";

export const TIMEOUT = 10_000;

export interface DifficultySignals {
    onlineCount: number;
    // Both of these describe the connecting address, not the server: the cost
    // of connecting is raised for the address that is misbehaving, never for
    // everyone else on the strength of someone else's strikes.
    ipConnectionCount: number;
    recentViolations: number;
}

export function getDifficulty(signals: DifficultySignals): number {
    const { pow } = config.security;
    let difficulty = pow.baseDifficulty;

    if (signals.onlineCount > pow.highLoadOnlineThreshold) difficulty += 1;
    if (signals.ipConnectionCount >= pow.highLoadIpConnectionThreshold)
        difficulty += 1;
    if (signals.recentViolations >= pow.violationRateThreshold) difficulty += 1;

    return Math.min(difficulty, pow.maxDifficulty);
}

/**
 * Highest `recentViolations` an address can ever present to `getDifficulty`.
 *
 * A strike list is wiped the moment it arms a lockout, and a locked-out
 * address is closed before its difficulty is ever computed - so the count
 * tops out one short of `strikesBeforeLockout`. A `violationRateThreshold`
 * above this is unreachable: the signal silently never fires, which looks
 * exactly like it working. Checked at boot rather than clamped, because
 * quietly reinterpreting a deployment's config is the worse surprise.
 */
export function reachableViolations(strikesBeforeLockout: number): number {
    return Math.max(0, strikesBeforeLockout - 1);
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
