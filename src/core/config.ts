import type { Algorithm } from "fast-jwt";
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
const TESTING = import.meta.env.NODE_ENV === "test";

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
 * Silences a webhook under the test runner.
 *
 * `lifecycle.test.ts` drives real `violation()` calls to prove the lockout
 * escalates, and every run of the suite posted "IP заблокирован — 203.0.113.1"
 * to the real Discord channel. That address is RFC 5737 documentation space,
 * so the alerts were self-evidently fictional to anyone reading closely - and
 * self-evidently noise to everyone else, which is worse: an alert channel that
 * cries wolf is an alert channel nobody reads.
 *
 * Blanked here rather than stubbed per test, because the next test to trip a
 * webhook should not have to remember. `DiscordWebhook.send` already treats an
 * empty URL as a no-op.
 */
const webhookUrl = (url: string | undefined) => (TESTING ? "" : (url ?? ""));

/**
 * An integer env var, where a *set* value that doesn't actually parse falls
 * back to `fallback` instead of becoming `NaN`. Every numeric knob in this
 * file goes through it or `floatEnv`.
 *
 * The `raw ? parseInt(raw) : fallback` idiom this file used to use only
 * guarded an *unset* env var - a set-but-malformed one (a typo, a stray
 * unit suffix) is still truthy and still reached `parseInt`, which returns
 * `NaN` just as silently. A `NaN` interval fires about every millisecond -
 * `GAME_TICK_MS=fifteen` read the database a thousand times a second - and
 * the two clock-drift bounds below compare *against* `NaN`, and every such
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
function intEnv(
    name: string,
    raw: string | undefined,
    fallback: number,
    min = -Infinity,
) {
    if (!raw?.trim()) return fallback;

    /* The whole value, not `parseInt`'s longest numeric prefix: that read
     * "15 seconds" as 15 and "1_000" as 1 without a word - a 15 ms game tick
     * where 15 s was meant. `min` is for the knobs something divides by or
     * steps with, where a 0 or a negative is not a setting but a hang. */
    const parsed = Number(raw.trim());
    if (!Number.isInteger(parsed) || parsed < min) {
        bootLogger.warn({ name, raw, fallback }, "config.invalid_env_value");
        return fallback;
    }

    return parsed;
}

/** As `intEnv`, for the knobs that are fractions. */
function floatEnv(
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

export const config = {
    /**
     * `NODE_ENV === "production"`/`"development"`, read once here rather than
     * as `process.env.NODE_ENV` at each call site - the single source of
     * truth CLAUDE.md's import rule already asks for everywhere else in this
     * file, and a security-relevant setting (whether an OAuth cookie is
     * marked `secure`) is exactly the kind of thing that should have one.
     */
    isProd: import.meta.env.NODE_ENV === "production",
    isDev: import.meta.env.NODE_ENV === "development",

    /** Postgres connection string. Schema is applied by hand: `bun run migrate`. */
    database: import.meta.env.DATABASE!,

    /**
     * `pg.Pool`'s own defaults leave `connectionTimeoutMillis` at `0` - no
     * timeout at all, so an unreachable Postgres or an exhausted pool hangs
     * a query forever instead of failing loudly. Given a real value here
     * for the same reason the WebSocket side already bounds everything that
     * can otherwise wait indefinitely (`idleTimeout`, `ackTimeout`, ...).
     */
    databasePool: {
        max: intEnv("POSTGRES_POOL_MAX", import.meta.env.POSTGRES_POOL_MAX, 10),
        idleTimeoutMs: intEnv(
            "POSTGRES_POOL_IDLE_TIMEOUT_MS",
            import.meta.env.POSTGRES_POOL_IDLE_TIMEOUT_MS,
            10_000,
        ),
        connectionTimeoutMs: intEnv(
            "POSTGRES_POOL_CONNECTION_TIMEOUT_MS",
            import.meta.env.POSTGRES_POOL_CONNECTION_TIMEOUT_MS,
            10_000,
        ),
        /* The same argument one level down: a connection timeout bounds
         * waiting *for* a client, nothing bounds what a client then waits on.
         * A query stuck behind a lock or on a half-open socket held its pooled
         * client forever, and ten of those were the whole pool - every
         * `bindUser` and every placement's `authorize()` then failed on the
         * connection timeout above. Server-side, so Postgres cancels the
         * statement rather than the client walking away from a connection
         * that is still busy. `migrate.ts` passes 0: an index build is
         * allowed to take as long as it takes. */
        statementTimeoutMs: intEnv(
            "POSTGRES_STATEMENT_TIMEOUT_MS",
            import.meta.env.POSTGRES_STATEMENT_TIMEOUT_MS,
            5_000,
        ),
    },
    webhook: {
        moderation: webhookUrl(import.meta.env.DISCORD_MODERATION_WEBHOOK_URL),
        // Optional - anti-bot telemetry (lockouts, suspicious timing) posts
        // here, separate from the human-actioned moderation channel. Unset =
        // the security webhook silently no-ops (see DiscordWebhook.send).
        security: webhookUrl(import.meta.env.DISCORD_SECURITY_WEBHOOK_URL),
    },
    oauth2: {
        discord: {
            bot: {
                token: import.meta.env.DISCORD_BOT_TOKEN!,
                id: import.meta.env.DISCORD_BOT_ID!,
                secret: import.meta.env.DISCORD_BOT_SECRET!,
            },
            guildId: import.meta.env.DISCORD_GUILD_ID!,
        },
        google: {
            id: import.meta.env.GOOGLE_CLIENT_ID!,
            secret: import.meta.env.GOOGLE_CLIENT_SECRET!,
        },
        twitch: {
            id: import.meta.env.TWITCH_CLIENT_ID!,
            secret: import.meta.env.TWITCH_CLIENT_SECRET!,
        },
        github: {
            id: import.meta.env.GITHUB_CLIENT_ID!,
            secret: import.meta.env.GITHUB_CLIENT_SECRET!,
        },
    },
    game: {
        // Defaults applied to a newly created game when the admin omits them,
        // and to the bootstrap game seeded into an empty database.
        name: import.meta.env.GAME_DEFAULT_NAME ?? "Pixelate It!",
        /* Through intEnv so a malformed value is logged rather than silently
         * NaN. Its range is enforced where it is spent - see
         * `composePlacement` - since `1_000` parses cleanly, as 1. */
        cooldown: intEnv(
            "GAME_DEFAULT_COOLDOWN",
            import.meta.env.GAME_DEFAULT_COOLDOWN,
            500,
        ),
        width: intEnv(
            "GAME_DEFAULT_WIDTH",
            import.meta.env.GAME_DEFAULT_WIDTH,
            100,
        ),
        height: intEnv(
            "GAME_DEFAULT_HEIGHT",
            import.meta.env.GAME_DEFAULT_HEIGHT,
            100,
        ),
        // Whether a new season attributes pixels to their author's tag.
        // Opt-out rather than opt-in: a season without a tag war is the
        // exception, so anything but an explicit "false" leaves it on.
        tagsEnabled: import.meta.env.GAME_DEFAULT_TAGS_ENABLED !== "false",
        // How often the scheduler checks for games to start or end.
        tickMs: intEnv("GAME_TICK_MS", import.meta.env.GAME_TICK_MS, 15_000),
        // Discord requires an end time on external scheduled events, but our
        // games may be open-ended. Open-ended games advertise this much and
        // get corrected when they actually end.
        nominalDurationMs: intEnv(
            "GAME_NOMINAL_DURATION_MS",
            import.meta.env.GAME_NOMINAL_DURATION_MS,
            7 * 24 * 60 * 60 * 1000,
        ),
    },
    stats: {
        // How often the aggregator looks for a finished season to process.
        // Its own timer rather than the game tick: a multi-second replay must
        // not delay a season start or the Discord reconcile.
        pollMs: intEnv("STATS_POLL_MS", import.meta.env.STATS_POLL_MS, 60_000),
        /* The statement timeout on the stats tables' own pool. The shared
         * pool's 5s is sized for a request; a season's rollup groups every
         * player in it and its upserts write them all, and on a large season
         * either outlasts 5s every time - read as an outage, retried for six
         * hours and then given up on. Still bounded, so a statement that
         * truly hangs is not waited on forever. */
        statementTimeoutMs: intEnv(
            "STATS_STATEMENT_TIMEOUT_MS",
            import.meta.env.STATS_STATEMENT_TIMEOUT_MS,
            120_000,
        ),
        // A claim older than this is assumed to belong to a crashed run and
        // is taken over. Comfortably longer than the slowest plausible replay.
        staleClaimMs: intEnv(
            "STATS_STALE_CLAIM_MS",
            import.meta.env.STATS_STALE_CLAIM_MS,
            10 * 60 * 1000,
        ),
        // How long the live standings of a running season are cached. Each
        // rebuild scans every pixel on the canvas.
        liveTtlMs: intEnv(
            "STATS_LIVE_TTL_MS",
            import.meta.env.STATS_LIVE_TTL_MS,
            30_000,
        ),
        /* Separate from liveTtlMs, and much shorter: the heatmap is watched
         * *while* people paint, so it has to feel live.
         *
         * This is only a floor against bursts, not a staleness budget - a
         * re-render happens solely when the canvas actually changed (see
         * Heatmap.version), so an idle season costs nothing however low this
         * goes. It exists because a render walks every pixel, which is ~0.2s
         * at the MAX_CANVAS_AREA cap. */
        heatmapTtlMs: intEnv(
            "STATS_HEATMAP_TTL_MS",
            import.meta.env.STATS_HEATMAP_TTL_MS,
            2_000,
        ),
        /* How soon a reclaimed pixel (taken back from whoever just took it)
         * counts as *fast* - see AuthorTally.fastReclaimCount in
         * aggregate.ts. Still a placeholder, and Phase 5's calibration run
         * (plans/unsteady-hand-plan.md) explains why it stays one: the one
         * real season available to calibrate against has no per-pixel
         * offset at all, so every reclaim's latency is quantised to the 15s
         * flush window it was recorded in and fastReclaimCount reads 0 for
         * every account regardless of this value. Needs a season recorded
         * under the current format (which does write offsets) before this
         * number means anything. */
        reclaimFastThresholdMs: intEnv(
            "STATS_RECLAIM_FAST_THRESHOLD_MS",
            import.meta.env.STATS_RECLAIM_FAST_THRESHOLD_MS,
            3_000,
        ),
        /* SPRT (behavior.ts's sprtBehavior/sprtVerdict) - the only verdict
         * this module still produces, for `LiveStats` rather than a
         * persisted season row (see the "пост-план" note in
         * plans/unsteady-hand-plan.md for why the persisted, Wilson-interval
         * side was retired rather than kept alongside it).
         *
         * **What decides a verdict is the break-even rate, not p0 or p1.**
         * The ratio drifts by n × (expected per-trial term), so for the
         * accounts that matter - thousands of placements - it crosses a bound
         * on whichever side of break-even the true rate sits, however close.
         * The first calibration put p0 at the population's middle (reclaim
         * p75 0.046, run median 0.947): break-even landed at 0.076 and 0.69,
         * inside the honest population, and replaying "Summer 2026" flagged
         * 13 of its 79 active accounts on reclaims and 4 on runs - three of
         * those the season's biggest multi-colour artists.
         *
         * Recalibrated on that replay (`aggregateSeason` over
         * 1782531159516.v11.mltn, 97 authors, 79 with n >= 50) so that
         * break-even sits in the gap between the honest population and the
         * two outliers plans/unsteady-hand-plan.md names:
         *
         * - reclaim 0.15/0.35, break-even 0.240. Honest max 0.232, outlier
         *   0.265. **The gap is thin** - revisit with a second season.
         * - run 0.40/0.15, break-even 0.262. Lowest artist 0.369, outlier
         *   0.101 - comfortable.
         *
         * On that replay exactly the two outliers come out "suspicious".
         * alpha/beta (false-positive/false-negative rate) are the standard
         * 0.05 each - convention, not measurement. */
        sprt: {
            reclaimRateP0: floatEnv(
                "STATS_SPRT_RECLAIM_RATE_P0",
                import.meta.env.STATS_SPRT_RECLAIM_RATE_P0,
                0.15,
            ),
            reclaimRateP1: floatEnv(
                "STATS_SPRT_RECLAIM_RATE_P1",
                import.meta.env.STATS_SPRT_RECLAIM_RATE_P1,
                0.35,
            ),
            runRateP0: floatEnv(
                "STATS_SPRT_RUN_RATE_P0",
                import.meta.env.STATS_SPRT_RUN_RATE_P0,
                0.4,
            ),
            runRateP1: floatEnv(
                "STATS_SPRT_RUN_RATE_P1",
                import.meta.env.STATS_SPRT_RUN_RATE_P1,
                0.15,
            ),
            alpha: floatEnv(
                "STATS_SPRT_ALPHA",
                import.meta.env.STATS_SPRT_ALPHA,
                0.05,
            ),
            beta: floatEnv(
                "STATS_SPRT_BETA",
                import.meta.env.STATS_SPRT_BETA,
                0.05,
            ),
            /* Trials below which a verdict is "undecided" whatever the ratio
             * says. Under the first calibration one trial moved the ratio by
             * ~2.6 against a bound of ~2.9, so two colour changes in a
             * player's first three placements put a newcomer on the
             * Academy's list. The p0/p1 above move it far less per trial,
             * but a verdict on a handful of placements is a verdict on
             * nothing either way. */
            minTrials: intEnv(
                "STATS_SPRT_MIN_TRIALS",
                import.meta.env.STATS_SPRT_MIN_TRIALS,
                50,
            ),
        },
    },
    /* The tag war's territories - see plans/territories-plan.md and
     * `TerritoryLedger`. */
    territories: {
        // Side of a square sector, in pixels.
        /* Calibrated on a replay of "Распространение" (200x200, 31
         * players, 9 tags): at 64 two sectors were held at the end and the
         * leader took 84% of the score; at 20, nineteen were held by five
         * tags and the leader took 43%. See plans/territories-plan.md. */
        sectorSize: intEnv(
            "TERRITORY_SECTOR_SIZE",
            import.meta.env.TERRITORY_SECTOR_SIZE,
            20,
            // Every sector coordinate is divided by it.
            1,
        ),
        /* How long a pixel has to stand before it counts. What makes a
         * sector held by artwork rather than by a flood, and what a raid has
         * to survive before it takes anything. */
        maturityMs: intEnv(
            "TERRITORY_MATURITY_MS",
            import.meta.env.TERRITORY_MATURITY_MS,
            10 * 60 * 1000,
        ),
        // How often holders are settled and scores paid.
        sampleMs: intEnv(
            "TERRITORY_SAMPLE_MS",
            import.meta.env.TERRITORY_SAMPLE_MS,
            60_000,
            /* The sampler steps by it: 0 made every instant NaN and it never
             * sampled, and a negative step never caught up - a hung loop. A
             * second, not 1 ms: the replays at boot and season end walk every
             * instant of the season, and at 1 ms that is ~2.6e9 of them for
             * a 30-day season. Finer than the live poll (2s) buys nothing. */
            1000,
        ),
        // Share of a sector's area a tag needs to hold it.
        holdShare: floatEnv(
            "TERRITORY_HOLD_SHARE",
            import.meta.env.TERRITORY_HOLD_SHARE,
            0.3,
            /* A fraction. "30" (meant as a percentage) read as a share no
             * tag can ever reach, and every sector stayed nobody's. */
            0,
            1,
        ),
        /* How long into a running season players may still change sides.
         * After it, someone who has painted under one tag cannot join
         * another - the bandwagon onto whoever is winning is what this
         * stops. Newcomers are never held to it. See `assertTransferOpen`.
         * Here rather than under `tags` because it is pinned to the season
         * with the rest of these. */
        transferWindowMs: intEnv(
            "TAG_TRANSFER_WINDOW_MS",
            import.meta.env.TAG_TRANSFER_WINDOW_MS,
            3 * 24 * 60 * 60 * 1000,
        ),
    },
    tags: {
        /* How long after dissolving a tag its owner must wait before founding
         * another.
         *
         * Deliberately long. Disbanding frees the name at once, so without a
         * cost one account can cycle names indefinitely - claim the one someone
         * else wants, dissolve, claim the next. One-tag-per-founder only bounds
         * how many are held at a time, not how fast they turn over.
         *
         * Renaming a tag does not incur this, so the honest reasons to dissolve
         * one (a typo, a rebrand) have a route that costs nothing.
         */
        disbandCooldownMs: intEnv(
            "TAG_DISBAND_COOLDOWN_MS",
            import.meta.env.TAG_DISBAND_COOLDOWN_MS,
            7 * 24 * 60 * 60 * 1000,
        ),

        /**
         * How long after renaming a tag its owner must wait to rename it
         * again.
         *
         * Deliberately much shorter than `disbandCooldownMs`, and does not
         * touch a tag's *first* rename ever - the honest typo/rebrand path
         * above still costs nothing on the one rename that matters for it.
         * What this bounds is repeated renaming, e.g. cycling a prominent
         * tag's name back and forth to draw attention. It cannot stop a
         * single well-timed rename by itself; that is what logging every
         * rename to the moderation webhook is for.
         */
        renameCooldownMs: intEnv(
            "TAG_RENAME_COOLDOWN_MS",
            import.meta.env.TAG_RENAME_COOLDOWN_MS,
            2 * 60 * 60 * 1000,
        ),
    },
    moderation: {
        rollback: {
            // Longest window a single rollback may cover. A rollback replays
            // the season from the start whatever the window, so this bounds
            // the blast radius rather than the cost.
            maxHours: intEnv(
                "ROLLBACK_MAX_HOURS",
                import.meta.env.ROLLBACK_MAX_HOURS,
                24,
            ),
            // Most pixels one rollback may rewrite. Every one is broadcast and
            // lands in the next delta, so an unbounded revert is a way to
            // rewrite the whole canvas in one request.
            maxPixels: intEnv(
                "ROLLBACK_MAX_PIXELS",
                import.meta.env.ROLLBACK_MAX_PIXELS,
                100_000,
            ),
        },
    },
    discord: {
        // Mirrors each scheduled game as a guild scheduled event. Needs the
        // bot to have "Manage Events" in DISCORD_GUILD_ID. Off by default so
        // local dev doesn't create events on the real server.
        events: {
            enabled: import.meta.env.DISCORD_GAME_EVENTS === "true",
        },
    },
    security: {
        jwt: {
            privateKey: import.meta.env.JWT_PRIVATE_KEY!,
            publicKey: import.meta.env.JWT_PUBLIC_KEY!,
            algorithm: import.meta.env.JWT_ALGORITHM as Algorithm,
            /**
             * How long an access token is good for.
             *
             * One number, because it was three: the cookie's own `maxAge` in
             * `modules/auth/constants.ts`, and an `expiresIn: "15m"` written out
             * by hand in both `refresh.route.ts` and `login/base-callback.ts`.
             * Nothing tied them together, so a cookie outliving its own token -
             * or the reverse, which is the quiet one, since the browser keeps
             * sending a JWT the server has already stopped accepting - was one
             * careless edit away.
             *
             * Milliseconds: what `Date.now()` arithmetic and the `expiresAt` on
             * the refresh response want. The cookie wants seconds and the signer
             * takes either, so that conversion happens at those call sites.
             *
             * Short on purpose. The refresh token (30 days, `path=/auth`) is
             * what keeps a session alive; this one only bounds how long a
             * revocation takes to bite on the HTTP side, and `bindUser` re-reads
             * the session row per request anyway.
             */
            accessTokenTtlMs: intEnv(
                "ACCESS_TOKEN_TTL_MS",
                import.meta.env.ACCESS_TOKEN_TTL_MS,
                15 * 60 * 1000,
            ),
            /**
             * The oldest a session may be, counted from the login that made
             * it (`createdAt(session.id)`), however recently it was used.
             *
             * Everything else about a session's life is idle time: the
             * refresh cookie's 30 days and `SessionCleanupService`'s sweep
             * both run from the last use, and each refresh restarts them. So a
             * session kept in use never ended - and neither did a copy of its
             * refresh token, for as long as whoever held it kept refreshing.
             * Past this, the next refresh is refused and the player signs in
             * again.
             */
            sessionMaxAgeMs: intEnv(
                "SESSION_MAX_AGE_MS",
                import.meta.env.SESSION_MAX_AGE_MS,
                90 * 24 * 60 * 60 * 1000,
            ),
        },
        websocket: {
            /* How far a connection's clock may sit from ours before the skew
             * is worth a log line. Telemetry only - nothing on the server
             * reads the timestamp these bound (see observeClock).
             *
             * Given defaults like every other knob here because the failure
             * without them was silent in the worst direction:
             * `parseInt(undefined)` is NaN, every comparison against NaN is
             * false, and observeClock then logs nothing whatever a client's
             * clock is doing. A deployment that had not set these two read as
             * a perfectly synchronised player base. The numbers are the ones
             * .env.example has always documented. */
            maxPastDrift: intEnv(
                "WEBSOCKET_MAX_PAST_DRIFT",
                import.meta.env.WEBSOCKET_MAX_PAST_DRIFT,
                15_000,
            ),
            maxFutureDrift: intEnv(
                "WEBSOCKET_MAX_FUTURE_DRIFT",
                import.meta.env.WEBSOCKET_MAX_FUTURE_DRIFT,
                3_000,
            ),
            maxMessagesPerSecond: intEnv(
                "WEBSOCKET_MAX_MESSAGE_RATE",
                import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE,
                20,
            ),
            /* Bounds the *address*, not the socket: `maxMessagesPerSecond`
             * above is per connection, and `maxConnectionsPerIp` defaults to
             * 200 - without this, one IP holding many sockets multiplies its
             * effective throughput by however many it opens. */
            maxMessagesPerSecondPerIp: intEnv(
                "WEBSOCKET_MAX_MESSAGE_RATE_PER_IP",
                import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE_PER_IP,
                100,
            ),
            /* What each socket an address holds adds to that address' message
             * budget, above the `maxMessagesPerSecondPerIp` floor. About two
             * messages a second is a player painting at the default 500ms
             * cooldown, so 3 leaves headroom for one who is also reconnecting
             * or fiddling with the timeline, and a full 200-socket house sits
             * at 600 - still an order of magnitude under what 200 sockets
             * could send if each spent its own 20. */
            ipRatePerConnection: intEnv(
                "WEBSOCKET_IP_RATE_PER_CONNECTION",
                import.meta.env.WEBSOCKET_IP_RATE_PER_CONNECTION,
                3,
            ),
            /* Upgrade attempts per address per ten seconds, held or not.
             * Deliberately double `maxConnectionsPerIp`: a whole full house
             * reconnecting at once, and then once more, is honest. */
            maxConnectAttemptsPerIp: intEnv(
                "WEBSOCKET_MAX_CONNECT_ATTEMPTS_PER_IP",
                import.meta.env.WEBSOCKET_MAX_CONNECT_ATTEMPTS_PER_IP,
                400,
            ),
            maxConnectionsPerIp: intEnv(
                "WEBSOCKET_MAX_CONNECTIONS_PER_IP",
                import.meta.env.WEBSOCKET_MAX_CONNECTIONS_PER_IP,
                200,
            ),
            /* Outbound queue a socket may hold before it is dropped. At ~20 B
             * per pixel frame this is some 50k frames behind: a connection
             * that far back is not catching up, and until it is closed the
             * queue is server memory growing without a bound. */
            maxBufferedBytes: intEnv(
                "WEBSOCKET_MAX_BUFFERED_BYTES",
                import.meta.env.WEBSOCKET_MAX_BUFFERED_BYTES,
                1_048_576,
            ),
            lockout: {
                strikesBeforeLockout: intEnv(
                    "WEBSOCKET_LOCKOUT_STRIKES",
                    import.meta.env.WEBSOCKET_LOCKOUT_STRIKES,
                    3,
                ),
                baseDurationMs: intEnv(
                    "WEBSOCKET_LOCKOUT_BASE_MS",
                    import.meta.env.WEBSOCKET_LOCKOUT_BASE_MS,
                    5_000,
                ),
                multiplier: intEnv(
                    "WEBSOCKET_LOCKOUT_MULTIPLIER",
                    import.meta.env.WEBSOCKET_LOCKOUT_MULTIPLIER,
                    4,
                ),
                maxDurationMs: intEnv(
                    "WEBSOCKET_LOCKOUT_MAX_MS",
                    import.meta.env.WEBSOCKET_LOCKOUT_MAX_MS,
                    1_800_000,
                ),
                violationWindowMs: intEnv(
                    "WEBSOCKET_LOCKOUT_WINDOW_MS",
                    import.meta.env.WEBSOCKET_LOCKOUT_WINDOW_MS,
                    300_000,
                ),
                /* An active lockout only lives in `ipLockout`'s in-memory map,
                 * so a redeploy - or a crash mid-incident - hands every
                 * currently-locked-out address a clean slate the moment the
                 * process comes back, for however much of its sentence was
                 * left. Unset (the default) keeps that behaviour exactly as
                 * it always was; set, an active lockout is mirrored to Redis
                 * (Bun's built-in client - no new dependency) with a TTL
                 * matching its own remaining time, and restored on boot
                 * before the socket listener starts accepting connections.
                 * Strike counts short of a lockout are not persisted - only
                 * a lockout actually being served survives a restart, the
                 * same way `lockoutTier` already survives one being served
                 * out in-process. */
                redisUrl: import.meta.env.REDIS_URL || null,
            },
            rotation: {
                intervalMs: intEnv(
                    "WEBSOCKET_ROTATION_INTERVAL_MS",
                    import.meta.env.WEBSOCKET_ROTATION_INTERVAL_MS,
                    900_000,
                ),
                maxMessages: intEnv(
                    "WEBSOCKET_ROTATION_MAX_MESSAGES",
                    import.meta.env.WEBSOCKET_ROTATION_MAX_MESSAGES,
                    2000,
                ),
            },
        },
        pow: {
            // `intEnv`, not the bare ternary: `difficultyIsFree`'s boot guard
            // only catches a value that compares `<= 0`, and a `NaN` operand
            // makes every such comparison `false` - so a non-numeric value
            // here would silently accept any nonce with no boot-time warning,
            // the same failure mode the comment on `intEnv` above describes.
            baseDifficulty: intEnv(
                "POW_BASE_DIFFICULTY",
                import.meta.env.POW_BASE_DIFFICULTY,
                3,
            ),
            maxDifficulty: intEnv(
                "POW_MAX_DIFFICULTY",
                import.meta.env.POW_MAX_DIFFICULTY,
                5,
            ),
            highLoadOnlineThreshold: intEnv(
                "POW_HIGH_LOAD_ONLINE",
                import.meta.env.POW_HIGH_LOAD_ONLINE,
                300,
            ),
            highLoadIpConnectionThreshold: intEnv(
                "POW_HIGH_LOAD_IP_CONN",
                import.meta.env.POW_HIGH_LOAD_IP_CONN,
                5,
            ),
            // Lockouts *this address* must have served inside the violation
            // window before its handshakes cost an extra difficulty level. 1
            // charges anyone who has been locked out at all recently; 2 waits
            // for a repeat. Per IP, so one abuser cannot raise the price of
            // connecting for everybody. Below 1 it applies to everyone, which
            // is `POW_BASE_DIFFICULTY` by another name - the websocket plugin
            // warns at boot if it is set that way.
            lockoutTierThreshold: intEnv(
                "POW_LOCKOUT_TIER_THRESHOLD",
                import.meta.env.POW_LOCKOUT_TIER_THRESHOLD,
                1,
            ),
        },
        timing: {
            jitterToleranceMs: intEnv(
                "PIXEL_TIMING_JITTER_MS",
                import.meta.env.PIXEL_TIMING_JITTER_MS,
                30,
            ),
            streakThreshold: intEnv(
                "PIXEL_TIMING_STREAK_THRESHOLD",
                import.meta.env.PIXEL_TIMING_STREAK_THRESHOLD,
                5,
            ),
            basePenaltyMs: intEnv(
                "PIXEL_TIMING_BASE_PENALTY_MS",
                import.meta.env.PIXEL_TIMING_BASE_PENALTY_MS,
                150,
            ),
            maxPenaltyMs: intEnv(
                "PIXEL_TIMING_MAX_PENALTY_MS",
                import.meta.env.PIXEL_TIMING_MAX_PENALTY_MS,
                2000,
            ),
            enforcePenalty: import.meta.env.PIXEL_TIMING_ENFORCE === "true",
        },
        /* The ceiling over one address across every HTTP route
         * (the `rateLimit` plugin, `app/rate-limit.ts`, keyed by `getClientKey()`).
         * Not the per-route limits - those are named tiers in that file, and
         * a route's own limit replaces rather than stacks with any global one,
         * which is why this is a separate counter and not the plugin's
         * default. Sized as a backstop for cost: an address is often a whole
         * network behind carrier-grade NAT, and one client makes tens of
         * requests a minute, so the default sits well above what a crowd
         * behind one address legitimately spends. */
        rateLimit: {
            max: intEnv("RATE_LIMIT_MAX", import.meta.env.RATE_LIMIT_MAX, 3000),
            windowMs: intEnv(
                "RATE_LIMIT_WINDOW_MS",
                import.meta.env.RATE_LIMIT_WINDOW_MS,
                60_000,
            ),
            /* How many accounts' worth of a per-account route one address may
             * spend (`addressLimit` in `core/rate-limit.ts`). Without it,
             * every extra account behind one address was another full budget
             * on every write route. Several rather than one, since an address
             * is often a household or a whole school. */
            userAddressFactor: Math.max(
                1,
                intEnv(
                    "RATE_LIMIT_USER_ADDRESS_FACTOR",
                    import.meta.env.RATE_LIMIT_USER_ADDRESS_FACTOR,
                    4,
                ),
            ),
        },
        /* How many leading bits of an IPv6 address make one client for every
         * IP-keyed limit (`clientKey` in `utils/header`). An IPv6 subscriber
         * is routed a whole prefix and can use any address in it, so keyed by
         * the full address each of those was a fresh budget. 64 is the
         * smallest block anybody is routed; lower it (56, 48) to count a
         * whole household or site as one, at the cost of lumping neighbours
         * together on providers that hand out small blocks. */
        ipv6KeyPrefix: Math.min(
            128,
            Math.max(
                1,
                intEnv("IPV6_KEY_PREFIX", import.meta.env.IPV6_KEY_PREFIX, 64),
            ),
        ),
        tokenEntropyBytes: 32,
    },
    recording: {
        // The season name lives on the game document now and reaches the
        // recording header through RecordingMeta, not from here.
        dir: import.meta.env.RECORDING_DIR ?? "./recordings",

        /**
         * How often a canvas snapshot is written beside the recording, so a
         * restart replays only what came after it rather than the whole
         * season. Zero disables it and boot goes back to a full replay.
         *
         * Boot costs about one second per 620,000 placements (BENCHMARKS §1),
         * so this is what bounds it: five minutes of play, whatever the season
         * has been doing for the last month. The cost of writing one is the
         * canvas itself, which is why it is minutes rather than seconds.
         */
        snapshotMs: intEnv(
            "RECORDING_SNAPSHOT_MS",
            import.meta.env.RECORDING_SNAPSHOT_MS,
            300_000,
        ),
    },
    avatars: {
        dir: import.meta.env.AVATARS_DIR ?? "./avatars",
    },
    modes: {
        /**
         * Master switch for game modes. A season keeps its modes on the
         * document either way - this only stops them acting, so that a mode
         * misbehaving on a live season can be stopped without a schema change
         * or a rollback.
         */
        enabled: import.meta.env.MODES_ENABLED !== "false",
        /* A ceiling on how many a season may declare. Not a technical limit -
         * a season nobody can explain in a sentence is the real cost. */
        maxPerGame: intEnv(
            "MODES_MAX_PER_GAME",
            import.meta.env.MODES_MAX_PER_GAME,
            4,
        ),
        /* Resolution of the shared timer. A mode declaring a shorter tick is
         * rounded up to this rather than firing every sweep. */
        sweepMs: intEnv("MODES_SWEEP_MS", import.meta.env.MODES_SWEEP_MS, 1000),
        /**
         * Pixels every mode together may paint in one sweep.
         *
         * Shared rather than per-mode: three painting modes would otherwise
         * triple what a season costs its recording and every connected client,
         * with nobody having chosen that. Spent in registry order.
         */
        maxPixelsPerSweep: intEnv(
            "MODES_MAX_PIXELS_PER_SWEEP",
            import.meta.env.MODES_MAX_PIXELS_PER_SWEEP,
            2048,
        ),
        /**
         * Shortest gap between two broadcasts of what the modes are doing.
         *
         * This goes to every connected client, so it is throttled for the same
         * reason the online count is - and it is throttled harder, because
         * what it carries is a counter rather than a countdown. A blot's
         * respawn deadline is a moment the client counts down to on its own;
         * only the size of the blot goes stale, and it goes stale by a pixel
         * or two.
         *
         * Nothing is sent at all unless something actually changed, so a
         * season without modes - or one whose modes are idle - costs nothing.
         */
        statePushMs: intEnv(
            "MODES_STATE_PUSH_MS",
            import.meta.env.MODES_STATE_PUSH_MS,
            15000,
        ),
    },
    /* The WebSocket listens on its own port, served by Bun rather than by
     * Fastify: `Bun.serve` can only upgrade a request that arrived at its own
     * fetch handler, and its native topic publish is 15x cheaper per client
     * than writing to sockets one at a time (BENCHMARKS.md §8). The ingress
     * routes socket.<domain> here and everything else to LISTEN_PORT. */
    socketPort: intEnv("SOCKET_PORT", import.meta.env.SOCKET_PORT, 4080),

    expiresIn: 30000,
    syncTime: 15000,

    /* Window placements are coalesced into one `Batch` over. Leading-edge, so
     * a quiet canvas still sends the first pixel at once and this only bites
     * once placements arrive faster than it - see PlacementPublisher. */
    broadcastTickMs: intEnv(
        "CANVAS_BROADCAST_TICK_MS",
        import.meta.env.CANVAS_BROADCAST_TICK_MS,
        50,
    ),

    /* `Snowflake` only has 10 bits for this (see shared/src/snowflake.ts),
     * and `process.pid` used to be the fallback - which looked unique but
     * isn't: a container's main process is routinely PID 1, so every replica
     * that forgets to set WORKER_ID would default to the *same* worker id
     * instead of colliding loudly. A fixed constant, matching `Snowflake`'s
     * own constructor default, makes that failure mode "every id comes from
     * worker 1" - still wrong for more than one instance, but the same wrong
     * every time rather than one that happens to vary with the OS's mood. */
    workerId: intEnv("WORKER_ID", import.meta.env.WORKER_ID, 1),

    /* Bearer token for GET /metrics. Unset means the route is never
     * registered at all: the numbers it serves - who is online, how the
     * anti-bot is doing - are not public, and ingress is a tunnel, so an
     * endpoint left open is open to everyone. Fail closed rather than ship a
     * default token nobody changes. */
    metrics: {
        token: import.meta.env.METRICS_TOKEN || null,
    },

    frontend: new URL(import.meta.env.FRONTEND_URL!),
    backend: new URL(import.meta.env.BACKEND_URL!),
};
