import type { Algorithm } from "fast-jwt";

export const config = {
    database: import.meta.env.DATABASE!,
    webhook: {
        moderation: import.meta.env.DISCORD_MODERATION_WEBHOOK_URL!
    },
    oauth2: {
        discord: {
            bot: {
                token: import.meta.env.DISCORD_BOT_TOKEN!,
                id: import.meta.env.DISCORD_BOT_ID!,
                secret: import.meta.env.DISCORD_BOT_SECRET!
            },
            guildId: import.meta.env.DISCORD_GUILD_ID!
        },
        google: {
            id: import.meta.env.GOOGLE_CLIENT_ID!,
            secret: import.meta.env.GOOGLE_CLIENT_SECRET!
        },
        twitch: {
            id: import.meta.env.TWITCH_CLIENT_ID!,
            secret: import.meta.env.TWITCH_CLIENT_SECRET!
        },
        github: {
            id: import.meta.env.GITHUB_CLIENT_ID!,
            secret: import.meta.env.GITHUB_CLIENT_SECRET!
        }
    },
    game: {
        name: "Pixelate It!",
        ended: false,
        cooldown: 500,
        height: 100,
        width: 100
    },
    security: {
        jwt: {
            privateKey: import.meta.env.JWT_PRIVATE_KEY!,
            publicKey: import.meta.env.JWT_PUBLIC_KEY!,
            algorithm: import.meta.env.JWT_ALGORITHM as Algorithm
        },
        websocket: {
            maxPastDrift: parseInt(import.meta.env.WEBSOCKET_MAX_PAST_DRIFT!),
            maxFutureDrift: parseInt(
                import.meta.env.WEBSOCKET_MAX_FUTURE_DRIFT!
            ),
            maxMessagesPerSecond: import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE
                ? parseInt(import.meta.env.WEBSOCKET_MAX_MESSAGE_RATE)
                : 20,
            maxConnectionsPerIp: import.meta.env
                .WEBSOCKET_MAX_CONNECTIONS_PER_IP
                ? parseInt(import.meta.env.WEBSOCKET_MAX_CONNECTIONS_PER_IP)
                : 20
        },
        tokenEntropyBytes: 32
    },
    recording: {
        dir: import.meta.env.RECORDING_DIR ?? "./recordings",
        name: import.meta.env.RECORDING_NAME ?? "Pixelate It!"
    },
    avatars: {
        dir: import.meta.env.AVATARS_DIR ?? "./avatars"
    },
    expiresIn: 30000,
    syncTime: 15000,

    workerId: import.meta.env.WORKER_ID
        ? parseInt(import.meta.env.WORKER_ID)
        : process.pid,

    frontend: new URL(import.meta.env.FRONTEND_URL!),
    backend: new URL(import.meta.env.BACKEND_URL!)
};
