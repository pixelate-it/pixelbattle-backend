import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { TagJoinMode, type MongoTag } from "@modules/tags";
import { UserRole, type MongoUser, type UserAuth } from "./entity";
import { serializeProfile } from "./routes/serialize";

const TAG: MongoTag = {
    id: 10n,
    name: "void",
    creator: 1n,
    owner: 1n,
    joinMode: TagJoinMode.Public,
    color: "#ff0000",
    memberCount: 1,
    disbandedAt: null,
};

const CONNECTIONS: UserAuth = {
    discord: { id: "d", username: "d#1", visible: true },
    google: { id: "g", username: "g@x", visible: false },
};

const makeUser = (over: Partial<MongoUser> = {}): MongoUser => ({
    id: 1n,
    username: "someone",
    tag: 10n,
    role: UserRole.User,
    badges: "0",
    avatar: null,
    banned: null,
    ...over,
});

const makeApp = (tags: MongoTag[], connections: UserAuth = CONNECTIONS) =>
    ({
        repository: {
            tags: {
                findById: async (id: bigint) =>
                    tags.find((tag) => tag.id === id) ?? null,
            },
            users: {
                findConnections: async (_id: bigint) => connections,
            },
        },
    }) as unknown as FastifyInstance;

describe("serializeProfile", () => {
    test("resolves the tag to a name rather than sending the snowflake", async () => {
        /* The client types `tag` as an object, so a bare snowflake here does
         * not render as an id - it renders as "#" with nothing after it. */
        const profile = await serializeProfile(
            makeApp([TAG]),
            makeUser(),
            false,
        );

        expect(profile.tag).toEqual({
            id: 10n,
            name: "void",
            color: "#ff0000",
        });
    });

    test("sends null for a membership whose tag is gone", async () => {
        const profile = await serializeProfile(makeApp([]), makeUser(), false);

        expect(profile.tag).toBeNull();
    });

    test("sends null when there is no tag at all", async () => {
        const profile = await serializeProfile(
            makeApp([TAG]),
            makeUser({ tag: null }),
            false,
        );

        expect(profile.tag).toBeNull();
    });

    test("hides private connections from everyone but the owner", async () => {
        const app = makeApp([TAG]);

        const stranger = await serializeProfile(app, makeUser(), false);
        const owner = await serializeProfile(app, makeUser(), true);

        expect(Object.keys(stranger.connections)).toEqual(["discord"]);
        expect(Object.keys(owner.connections)).toEqual(["discord", "google"]);
    });

    /* Sent to everyone, it made every ban public, and `GET /bans/:id`'s 404
     * for somebody else's ban told nobody anything the profile had not. */
    test("tells only the player and staff that they are banned", async () => {
        const app = makeApp([TAG]);
        const banned = makeUser({ banned: 77n });

        expect((await serializeProfile(app, banned, false)).banned).toBeNull();
        expect((await serializeProfile(app, banned, true)).banned).toBe(77n);
        expect((await serializeProfile(app, banned, false, true)).banned).toBe(
            77n,
        );
    });
});
