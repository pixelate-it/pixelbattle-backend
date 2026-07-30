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
