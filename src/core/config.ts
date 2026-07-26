import type { Algorithm } from "fast-jwt";

export const config = {
    database: import.meta.env.DATABASE!,
    webhook: {
        moderation: import.meta.env.DISCORD_MODERATION_WEBHOOK_URL!,
        // Optional - anti-bot telemetry (lockouts, suspicious timing) posts
        // here, separate from the human-actioned moderation channel. Unset =
        // the security webhook silently no-ops (see DiscordWebhook.send).
        security: import.meta.env.DISCORD_SECURITY_WEBHOOK_URL ?? "",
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
        cooldown: import.meta.env.GAME_DEFAULT_COOLDOWN
            ? parseInt(import.meta.env.GAME_DEFAULT_COOLDOWN)
            : 500,
        width: import.meta.env.GAME_DEFAULT_WIDTH
            ? parseInt(import.meta.env.GAME_DEFAULT_WIDTH)
            : 100,
        height: import.meta.env.GAME_DEFAULT_HEIGHT
            ? parseInt(import.meta.env.GAME_DEFAULT_HEIGHT)
            : 100,
        // How often the scheduler checks for games to start or end.
        tickMs: import.meta.env.GAME_TICK_MS
            ? parseInt(import.meta.env.GAME_TICK_MS)
            : 15_000,
        // Discord requires an end time on external scheduled events, but our
        // games may be open-ended. Open-ended games advertise this much and
        // get corrected when they actually end.
        nominalDurationMs: import.meta.env.GAME_NOMINAL_DURATION_MS
            ? parseInt(import.meta.env.GAME_NOMINAL_DURATION_MS)
            : 7 * 24 * 60 * 60 * 1000,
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
        },
        websocket: {
            maxPastDrift: parseInt(import.meta.env.WEBSOCKET_MAX_PAST_DRIFT!),
            maxFutureDrift: parseInt(
                import.meta.env.WEBSOCKET_MAX_FUTURE_DRIFT!,
            ),
            maxMessagesPerSecond: import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE
                ? parseInt(import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE)
                : 20,
            maxConnectionsPerIp: import.meta.env
                .WEBSOCKET_MAX_CONNECTIONS_PER_IP
                ? parseInt(import.meta.env.WEBSOCKET_MAX_CONNECTIONS_PER_IP)
                : 200,
            lockout: {
                strikesBeforeLockout: import.meta.env.WEBSOCKET_LOCKOUT_STRIKES
                    ? parseInt(import.meta.env.WEBSOCKET_LOCKOUT_STRIKES)
                    : 3,
                baseDurationMs: import.meta.env.WEBSOCKET_LOCKOUT_BASE_MS
                    ? parseInt(import.meta.env.WEBSOCKET_LOCKOUT_BASE_MS)
                    : 5_000,
                multiplier: import.meta.env.WEBSOCKET_LOCKOUT_MULTIPLIER
                    ? parseInt(import.meta.env.WEBSOCKET_LOCKOUT_MULTIPLIER)
                    : 4,
                maxDurationMs: import.meta.env.WEBSOCKET_LOCKOUT_MAX_MS
                    ? parseInt(import.meta.env.WEBSOCKET_LOCKOUT_MAX_MS)
                    : 1_800_000,
                violationWindowMs: import.meta.env.WEBSOCKET_LOCKOUT_WINDOW_MS
                    ? parseInt(import.meta.env.WEBSOCKET_LOCKOUT_WINDOW_MS)
                    : 300_000,
            },
            rotation: {
                intervalMs: import.meta.env.WEBSOCKET_ROTATION_INTERVAL_MS
                    ? parseInt(import.meta.env.WEBSOCKET_ROTATION_INTERVAL_MS)
                    : 900_000,
                maxMessages: import.meta.env.WEBSOCKET_ROTATION_MAX_MESSAGES
                    ? parseInt(import.meta.env.WEBSOCKET_ROTATION_MAX_MESSAGES)
                    : 2000,
            },
        },
        pow: {
            baseDifficulty: import.meta.env.POW_BASE_DIFFICULTY
                ? parseInt(import.meta.env.POW_BASE_DIFFICULTY)
                : 3,
            maxDifficulty: import.meta.env.POW_MAX_DIFFICULTY
                ? parseInt(import.meta.env.POW_MAX_DIFFICULTY)
                : 5,
            highLoadOnlineThreshold: import.meta.env.POW_HIGH_LOAD_ONLINE
                ? parseInt(import.meta.env.POW_HIGH_LOAD_ONLINE)
                : 300,
            highLoadIpConnectionThreshold: import.meta.env.POW_HIGH_LOAD_IP_CONN
                ? parseInt(import.meta.env.POW_HIGH_LOAD_IP_CONN)
                : 5,
            violationRateThreshold: import.meta.env.POW_VIOLATION_RATE_THRESHOLD
                ? parseInt(import.meta.env.POW_VIOLATION_RATE_THRESHOLD)
                : 20,
        },
        timing: {
            jitterToleranceMs: import.meta.env.PIXEL_TIMING_JITTER_MS
                ? parseInt(import.meta.env.PIXEL_TIMING_JITTER_MS)
                : 30,
            streakThreshold: import.meta.env.PIXEL_TIMING_STREAK_THRESHOLD
                ? parseInt(import.meta.env.PIXEL_TIMING_STREAK_THRESHOLD)
                : 5,
            basePenaltyMs: import.meta.env.PIXEL_TIMING_BASE_PENALTY_MS
                ? parseInt(import.meta.env.PIXEL_TIMING_BASE_PENALTY_MS)
                : 150,
            maxPenaltyMs: import.meta.env.PIXEL_TIMING_MAX_PENALTY_MS
                ? parseInt(import.meta.env.PIXEL_TIMING_MAX_PENALTY_MS)
                : 2000,
            enforcePenalty: import.meta.env.PIXEL_TIMING_ENFORCE === "true",
        },
        tokenEntropyBytes: 32,
    },
    recording: {
        // The season name lives on the game document now and reaches the
        // recording header through RecordingMeta, not from here.
        dir: import.meta.env.RECORDING_DIR ?? "./recordings",
    },
    avatars: {
        dir: import.meta.env.AVATARS_DIR ?? "./avatars",
    },
    expiresIn: 30000,
    syncTime: 15000,

    workerId: import.meta.env.WORKER_ID
        ? parseInt(import.meta.env.WORKER_ID)
        : process.pid,

    frontend: new URL(import.meta.env.FRONTEND_URL!),
    backend: new URL(import.meta.env.BACKEND_URL!),
};
