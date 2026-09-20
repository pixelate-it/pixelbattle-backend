import { config } from "@core/config";
import type { SocketConnection } from "@core/websocket";
import type { MongoUser } from "@modules/users";
import { webhook } from "@utils";

const SWEEP_IDLE_MS = 30 * 60 * 1000;

export interface TimingState {
    lastAt: number;
    streak: number;
    /**
     * The cooldown this player was actually charged last time, which is what
     * their next interval is judged against.
     *
     * Not the season's `game.cooldown`: what a player is served can differ
     * from it. The escalating penalty below already makes it differ, and a
     * season mode with a discount or a surcharge would too. Judging a real
     * interval against a number the player was never given makes a perfectly
     * human gap look machine-exact, or the reverse - either way the heuristic
     * ends up describing the server's arithmetic rather than the player's
     * behaviour, and the enforcement flag turns that into a cooldown penalty
     * for waiting exactly as long as they were told to.
     */
    expected: number;
}

const timing = new Map<bigint, TimingState>();

const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [userId, state] of timing) {
        if (now - state.lastAt > SWEEP_IDLE_MS) timing.delete(userId);
    }
}, SWEEP_IDLE_MS);

/* Unref'd: an idle sweep of a map that only grows with players has no reason to
 * hold the event loop open. Bare, this was one of the timers `app.close()` could
 * not reach, and a half-hour interval is a long time to wait for a process that
 * has been asked to stop. */
sweeper.unref?.();

/** Stops the sweep. Called from the `canvas` plugin's `onClose`. */
export function disposeTimingSweeper() {
    clearInterval(sweeper);
}

export interface TimingVerdict {
    streak: number;
    /**
     * Penalty in ms, before `enforcePenalty` is consulted. The raw figure is
     * what gets logged - the point of the observe-only mode is to see what
     * would have been charged.
     */
    penalty: number;
    driftMs: number;
}

/**
 * What the heuristic makes of one interval between placements.
 *
 * A human aiming at a cooldown scatters by hundreds of milliseconds; a script
 * waiting on a timer lands on the boundary every time. So the signal is not
 * speed - it is *precision*, repeated. Any human-looking gap resets the streak
 * outright, which is what keeps a slow connection or a distracted player from
 * ever accumulating one.
 *
 * Pure, so the decision can be tested without a request, a log or a webhook.
 */
export function assessTiming(state: TimingState, now: number): TimingVerdict {
    const driftMs = Math.abs(now - state.lastAt - state.expected);
    const suspicious = driftMs <= config.security.timing.jitterToleranceMs;
    const streak = suspicious ? state.streak + 1 : 0;

    if (streak < config.security.timing.streakThreshold)
        return { streak, penalty: 0, driftMs };

    const strikeIndex = streak - config.security.timing.streakThreshold + 1;

    return {
        streak,
        penalty: Math.min(
            config.security.timing.basePenaltyMs * strikeIndex,
            config.security.timing.maxPenaltyMs,
        ),
        driftMs,
    };
}

/**
 * Records this placement against the player's timing history and returns the
 * cooldown penalty to add, if any.
 *
 * Always leaves an entry behind, including on the very first placement - the
 * caller relies on that to stamp what it ended up charging.
 */
export function timingPenalty(
    user: MongoUser,
    connection: SocketConnection,
): number {
    const now = Date.now();
    const state = timing.get(user.id);

    if (!state) {
        timing.set(user.id, {
            lastAt: now,
            streak: 0,
            expected: connection.app.game.cooldown,
        });
        return 0;
    }

    const verdict = assessTiming(state, now);

    state.streak = verdict.streak;
    state.lastAt = now;

    /* Gated on the streak rather than on the penalty being non-zero: with
     * `basePenaltyMs` configured to 0 the streak is still the thing worth
     * knowing about, and the observe-only deployment is exactly the one that
     * wants the log. */
    if (verdict.streak < config.security.timing.streakThreshold) return 0;

    connection.log.info(
        {
            id: user.id.toString(),
            streak: verdict.streak,
            driftMs: verdict.driftMs,
            penaltyMs: verdict.penalty,
            enforced: config.security.timing.enforcePenalty,
        },
        "pixel.suspicious_timing",
    );

    // Only alert on the transition (the first placement that crosses the
    // threshold), not on every subsequent suspicious pixel in the streak -
    // the log line above still fires every time for the full trail.
    if (verdict.streak === config.security.timing.streakThreshold)
        webhook.security
            .suspiciousTiming({
                player: user,
                streak: verdict.streak,
                driftMs: verdict.driftMs,
            })
            .catch(() => {});

    return config.security.timing.enforcePenalty ? verdict.penalty : 0;
}

/**
 * Stamps what the player was actually charged, for the next interval to be
 * measured against. Separate from `timingPenalty` because the figure is only
 * known after the penalty it returns has been added to the season's base.
 */
export function expectCooldown(userId: bigint, effective: number) {
    const state = timing.get(userId);
    if (state) state.expected = effective;
}
