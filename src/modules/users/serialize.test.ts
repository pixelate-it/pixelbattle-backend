import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { TagJoinMode, type MongoTag } from "@modules/tags/entity";
import { UserRole, type MongoUser } from "./entity";
import { serializeProfile } from "./routes/serialize";

const TAG: MongoTag = {
    _id: 10n,
    name: "void",
    creator: 1n,
    owner: 1n,
    joinMode: TagJoinMode.Public,
    colour: "#ff0000",
    memberCount: 1,
    createdAt: new Date("2026-07-26T12:00:00.000Z"),
    disbandedAt: null,
};

const makeUser = (over: Partial<MongoUser> = {}): MongoUser => ({
    _id: 1n,
    username: "someone",
    tag: 10n,
    role: UserRole.User,
    badges: 0,
    avatar: null,
    banned: null,
    connections: {
        discord: { id: "d", username: "d#1", visible: true },
        google: { id: "g", username: "g@x", visible: false },
    } as MongoUser["connections"],
    ...over,
});

const makeApp = (tags: MongoTag[]) =>
    ({
        repository: {
            tags: {
                findById: async (_id: bigint) =>
                    tags.find((tag) => tag._id === _id) ?? null,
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
            _id: 10n,
            name: "void",
            colour: "#ff0000",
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
});
