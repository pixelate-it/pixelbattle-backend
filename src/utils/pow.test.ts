import { describe, it, expect } from "bun:test";
import { getDifficulty, check, generate, reachableViolations } from "./pow";
import { config } from "@core/config";

const { pow } = config.security;

function solve(challenge: string, difficulty: number): string {
    const prefix = "0".repeat(difficulty);
    for (let nonce = 0; ; nonce++) {
        const hash = new Bun.CryptoHasher("sha256")
            .update(challenge)
            .update(String(nonce))
            .digest("hex");
        if (hash.startsWith(prefix)) return String(nonce);
    }
}

describe("generate", () => {
    it("returns a 32-character hex string", () => {
        const challenge = generate();
        expect(challenge).toMatch(/^[0-9a-f]{32}$/);
    });

    it("returns a different value on each call", () => {
        expect(generate()).not.toBe(generate());
    });
});

describe("check", () => {
    it("accepts any nonce at difficulty 0", () => {
        expect(check("anything", "0", 0)).toBe(true);
        expect(check("anything", "not-a-real-solution", 0)).toBe(true);
    });

    it("accepts a correctly-solved nonce for a given difficulty", () => {
        const challenge = "fixed-challenge";
        const nonce = solve(challenge, 2);
        expect(check(challenge, nonce, 2)).toBe(true);
    });

    it("rejects a nonce solved for a lower difficulty than required", () => {
        const challenge = "fixed-challenge-2";
        const nonce = solve(challenge, 1);

        // The nonce is only guaranteed to satisfy difficulty 1, not 2+ - if
        // it happens to also satisfy 2 (1/16 chance) bump the difficulty
        // we're asserting against so the test stays meaningful.
        const higherDifficulty = check(challenge, nonce, 2) ? 3 : 2;
        expect(check(challenge, nonce, higherDifficulty)).toBe(false);
    });

    it("rejects a nonce solved against a different challenge", () => {
        const nonce = solve("challenge-a", 2);
        expect(check("challenge-b", nonce, 2)).toBe(false);
    });
});

describe("reachableViolations", () => {
    it("stops one short of the strike count that arms a lockout", () => {
        // At the third strike the address is locked out and its slate wiped,
        // and a locked-out address never reaches getDifficulty - so 2 is the
        // most it can ever present.
        expect(reachableViolations(3)).toBe(2);
    });

    it("never reports a negative count", () => {
        expect(reachableViolations(1)).toBe(0);
        expect(reachableViolations(0)).toBe(0);
    });

    it("marks the configured threshold as reachable or not", () => {
        const { lockout } = config.security.websocket;
        const reachable = reachableViolations(lockout.strikesBeforeLockout);

        // Guards the pairing the boot warning exists for: a threshold above
        // this is dead config that looks exactly like a working one.
        expect(pow.violationRateThreshold).toBeLessThanOrEqual(reachable);
    });
});

describe("getDifficulty", () => {
    const quietSignals = {
        onlineCount: 0,
        ipConnectionCount: 0,
        recentViolations: 0,
    };

    it("returns baseDifficulty when no signal crosses its threshold", () => {
        expect(getDifficulty(quietSignals)).toBe(pow.baseDifficulty);
    });

    it("adds one for high online count", () => {
        expect(
            getDifficulty({
                ...quietSignals,
                onlineCount: pow.highLoadOnlineThreshold + 1,
            }),
        ).toBe(Math.min(pow.baseDifficulty + 1, pow.maxDifficulty));
    });

    it("adds one for a saturated per-IP connection count", () => {
        expect(
            getDifficulty({
                ...quietSignals,
                ipConnectionCount: pow.highLoadIpConnectionThreshold,
            }),
        ).toBe(Math.min(pow.baseDifficulty + 1, pow.maxDifficulty));
    });

    it("adds one for a high recent violation count", () => {
        expect(
            getDifficulty({
                ...quietSignals,
                recentViolations: pow.violationRateThreshold,
            }),
        ).toBe(Math.min(pow.baseDifficulty + 1, pow.maxDifficulty));
    });

    it("stacks multiple signals but never exceeds maxDifficulty", () => {
        expect(
            getDifficulty({
                onlineCount: pow.highLoadOnlineThreshold + 1,
                ipConnectionCount: pow.highLoadIpConnectionThreshold + 10,
                recentViolations: pow.violationRateThreshold + 10,
            }),
        ).toBe(pow.maxDifficulty);
    });

    it("does not add a point when a signal is just below its threshold", () => {
        expect(
            getDifficulty({
                onlineCount: pow.highLoadOnlineThreshold,
                ipConnectionCount: pow.highLoadIpConnectionThreshold - 1,
                recentViolations: pow.violationRateThreshold - 1,
            }),
        ).toBe(pow.baseDifficulty);
    });
});
