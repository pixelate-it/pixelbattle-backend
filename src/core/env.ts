import pino from "pino";

/**
 * Whether this process is `bun test`.
 *
 * `bun test` sets `NODE_ENV=test` and its value wins over the `.env` the
 * project ships - which matters, because **Bun loads that `.env` into every
 * script in the project, the test runner included**. So a unit test does not
 * get a blank environment: it gets the developer's real credentials, real
 * database string and real webhook URLs unless something says otherwise.
 *
 * This is what says otherwise, for the one class of them that reaches the
 * outside world on its own.
 */
export const TESTING = import.meta.env.NODE_ENV === "test";

/**
 * A structured logger for config validation that runs before `app.log`
 * exists - this module is imported (and its top-level code run) well before
 * `core/index.ts` constructs the Fastify instance, so there is no decorator
 * to log through yet. Deliberately not `console.warn`: every other boot-time
 * misconfig warning in this codebase (`pow.lockout_tier_threshold_unconditional`,
 * `pow.difficulty_accepts_any_nonce`) is a structured pino event an operator's
 * log pipeline can filter on, and a config-parsing warning is exactly the same
 * kind of thing. Silenced under the test runner for the same reason the
 * webhook is, just below.
 */
const bootLogger = pino({
    level: TESTING ? "silent" : (import.meta.env.LOG_LEVEL ?? "info"),
});

/**
 * An integer env var, where a *set* value that doesn't actually parse falls
 * back to `fallback` instead of becoming `NaN`. Numeric settings use it or
 * `floatEnv`.
 *
 * The `raw ? parseInt(raw) : fallback` idiom this file used to use only
 * guarded an *unset* env var - a set-but-malformed one (a typo, a stray
 * unit suffix) is still truthy and still reached `parseInt`, which returns
 * `NaN` just as silently. A `NaN` interval fires about every millisecond -
 * `GAME_TICK_MS=fifteen` read the database a thousand times a second - and
 * the two clock-drift bounds compare *against* `NaN`, and every such
 * comparison is `false`, so the deployment read as a perfectly synchronised
 * player base instead of failing loudly. Warned here rather than silently
 * falling back, for the same reason the websocket plugin's own boot-time
 * misconfig checks warn instead of clamping: reinterpreting a deployment's
 * config without saying so is the worse surprise.
 *
 * A blank value counts as unset: `Number("")` is 0, so a value of only
 * whitespace would otherwise read as a deliberate zero - a 0 ms interval, or
 * a proof-of-work that accepts any nonce.
 */
export function intEnv(
    name: string,
    raw: string | undefined,
    fallback: number,
    min = -Infinity,
    max = Infinity,
) {
    if (!raw?.trim()) return fallback;

    /* The whole value, not `parseInt`'s longest numeric prefix: that read
     * "15 seconds" as 15 and "1_000" as 1 without a word - a 15 ms game tick
     * where 15 s was meant. `min` is for the knobs something divides by or
     * steps with, where a 0 or a negative is not a setting but a hang. */
    const parsed = Number(raw.trim());
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        bootLogger.warn({ name, raw, fallback }, "config.invalid_env_value");
        return fallback;
    }

    return parsed;
}

/** As `intEnv`, for the knobs that are fractions. */
export function floatEnv(
    name: string,
    raw: string | undefined,
    fallback: number,
    min = -Infinity,
    max = Infinity,
) {
    if (!raw?.trim()) return fallback;

    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
        bootLogger.warn({ name, raw, fallback }, "config.invalid_env_value");
        return fallback;
    }

    return parsed;
}
