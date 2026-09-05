import { describe, it, expect } from "bun:test";
import {
    difficultyIsFree,
    getDifficulty,
    check,
    generate,
    tierThresholdIsUnconditional,
} from "./pow";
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

describe("tierThresholdIsUnconditional", () => {
    it("flags a threshold that every address already meets", () => {
        // A spotless address reports tier 0, so `>= 0` charges everybody.
        expect(tierThresholdIsUnconditional(0)).toBe(true);
        expect(tierThresholdIsUnconditional(-1)).toBe(true);
    });

    it("accepts a threshold that takes a served lockout to reach", () => {
        expect(tierThresholdIsUnconditional(1)).toBe(false);
        expect(tierThresholdIsUnconditional(2)).toBe(false);
    });

    it("holds for what this deployment is actually configured with", () => {
        expect(tierThresholdIsUnconditional(pow.lockoutTierThreshold)).toBe(
            false,
        );
    });
});

describe("difficultyIsFree", () => {
    /* The condition `check`'s own first test demonstrates: at difficulty 0 it
     * accepts a nonce nobody solved anything to produce. */
    it("flags a base difficulty that accepts any nonce", () => {
        expect(difficultyIsFree(0, 5)).toBe(true);
        expect(difficultyIsFree(-1, 5)).toBe(true);
    });

    it("flags a cap of zero whatever the base asks for", () => {
        // getDifficulty caps against maxDifficulty, so this one wins.
        expect(difficultyIsFree(4, 0)).toBe(true);
    });

    it("accepts a difficulty that costs the client something", () => {
        expect(difficultyIsFree(1, 5)).toBe(false);
        expect(difficultyIsFree(3, 3)).toBe(false);
    });

    it("holds for what this deployment is actually configured with", () => {
        expect(difficultyIsFree(pow.baseDifficulty, pow.maxDifficulty)).toBe(
            false,
        );
    });
});

describe("getDifficulty", () => {
    const quietSignals = {
        onlineCount: 0,
        ipConnectionCount: 0,
        recentLockouts: 0,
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

    it("adds one for an address that has served a lockout recently", () => {
        expect(
            getDifficulty({
                ...quietSignals,
                recentLockouts: pow.lockoutTierThreshold,
            }),
        ).toBe(Math.min(pow.baseDifficulty + 1, pow.maxDifficulty));
    });

    it("leaves an address that has never been locked out at base", () => {
        // The signal it replaced could not tell these apart: strikes are
        // wiped when they arm a lockout, so a repeat offender returning from
        // one looked exactly like somebody who had never misbehaved.
        expect(getDifficulty({ ...quietSignals, recentLockouts: 0 })).toBe(
            pow.baseDifficulty,
        );
    });

    it("stacks multiple signals but never exceeds maxDifficulty", () => {
        expect(
            getDifficulty({
                onlineCount: pow.highLoadOnlineThreshold + 1,
                ipConnectionCount: pow.highLoadIpConnectionThreshold + 10,
                recentLockouts: pow.lockoutTierThreshold + 10,
            }),
        ).toBe(pow.maxDifficulty);
    });

    it("does not add a point when a signal is just below its threshold", () => {
        expect(
            getDifficulty({
                onlineCount: pow.highLoadOnlineThreshold,
                ipConnectionCount: pow.highLoadIpConnectionThreshold - 1,
                recentLockouts: pow.lockoutTierThreshold - 1,
            }),
        ).toBe(pow.baseDifficulty);
    });
});
