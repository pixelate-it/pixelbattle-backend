import { Snowflake } from "@shared";
import { readFile, writeFile } from "fs/promises";

const snowflake = new Snowflake(process.pid);
console.log(`pid: ${process.pid}, workerID: ${process.pid}`);

interface OldBan {
    moderatorID: string;
    timeout: number;
    reason: string;
}

interface OldUser {
    _id?: any;
    userID: string;
    username: string;
    tag: string | null;
    cooldown: number;
    role: number;
    token: string;
    badges: any[];
    points: number;
    banned: OldBan | null;
}

function toEJson(value: bigint) {
    return { $numberLong: value.toString() };
}

function toDateEJson(date: Date) {
    return { $date: date.toISOString() };
}

function parseTokenTimestamp(token: string): number {
    const base36ts = token.split(".").at(-1)!;
    return parseInt(base36ts, 36);
}

function mapRole(oldRole: number): number {
    return ({ 0: 0, 1: 5, 2: 6 } as Record<number, number>)[oldRole] ?? 0;
}

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function isInfinityBan(timeout: number): boolean {
    return timeout - Date.now() > ONE_YEAR_MS;
}

let tokenSequence = 0n;

function snowflakeFromToken(token: string): bigint {
    const base36ts = token.split(".").at(-1)!;
    const timestamp = parseInt(base36ts, 36);
    const epoch = 1651440000000;
    return (BigInt(timestamp - epoch) << 22n) | (1n << 12n) | tokenSequence++;
}

const usedUsernames = new Set<string>();

function sanitizeUsername(username: string): string {
    const sanitized = username.replace(/[^a-zA-Z0-9_-]/g, "_");
    return sanitized.length >= 3 ? sanitized : sanitized.padEnd(3, "_");
}

function uniqueUsername(base: string): string {
    let username = sanitizeUsername(base);
    let counter = 1;

    while (usedUsernames.has(username.toLowerCase())) {
        const suffix = `_${counter++}`;
        username = sanitizeUsername(base).slice(0, 20 - suffix.length) + suffix;
    }

    usedUsernames.add(username.toLowerCase());
    return username;
}

async function migrate() {
    const raw = await readFile("./pixelbattle.users.json", "utf-8");
    const users: OldUser[] = JSON.parse(raw);

    const discordToSnowflake = new Map<string, bigint>();
    for (const user of users) {
        discordToSnowflake.set(user.userID, snowflakeFromToken(user.token));
    }

    console.log(
        `Users: ${users.length}, Unique snowflakes: ${new Set(discordToSnowflake.values()).size}`
    );

    const newUsers = [];
    const newBans = [];

    for (const user of users) {
        const _id = discordToSnowflake.get(user.userID)!;

        let bannedRef = null;

        if (user.banned) {
            const banId = snowflake.generate();
            const decoded = Snowflake.decode(banId);
            console.log(
                `ban: ${banId}, ts: ${decoded.timestamp}, seq: ${decoded.sequence}`
            );
            const moderatorId = discordToSnowflake.get(
                user.banned.moderatorID
            )!;
            const until = isInfinityBan(user.banned.timeout)
                ? null
                : new Date(user.banned.timeout);

            newBans.push({
                _id: toEJson(banId),
                player: toEJson(_id),
                moderator: toEJson(moderatorId),
                reason: user.banned.reason ?? null,
                until: until ? toDateEJson(until) : null
            });

            bannedRef = toEJson(banId);
        }

        newUsers.push({
            _id: toEJson(_id),
            email: null,
            username: uniqueUsername(user.username),
            tag: null,
            role: mapRole(user.role),
            badges: 0,
            karma: user.points,
            banned: bannedRef,
            connections: {
                discord: {
                    visible: true,
                    username: user.username,
                    id: user.userID
                },
                google: null,
                twitch: null,
                github: null
            }
        });
    }

    await writeFile("./users.migrated.json", JSON.stringify(newUsers, null, 2));
    await writeFile("./bans.migrated.json", JSON.stringify(newBans, null, 2));

    const banIds = newBans.map((b) => b._id.$numberLong);
    const unique = new Set(banIds);
    console.log(`Total: ${banIds.length}, Unique: ${unique.size}`);
    console.log(`Users: ${newUsers.length}, Bans: ${newBans.length}`);
}

migrate();
