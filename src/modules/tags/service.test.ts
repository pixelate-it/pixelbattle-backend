import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { UserRole, type MongoUser } from "@modules/users";
import {
    TagJoinMode,
    TagRequestStatus,
    type MongoTag,
    type MongoTagRequest,
} from "./entity";
import {
    acceptRequest,
    cancelRequest,
    disband,
    join,
    reconcileMembers,
    rejectRequest,
    removeMember,
    transfer,
} from "./service";

const OWNER = 1n;
const MEMBER = 2n;
const OUTSIDER = 3n;

const makeTag = (over: Partial<MongoTag> = {}): MongoTag => ({
    _id: 10n,
    name: "void",
    creator: OWNER,
    owner: OWNER,
    joinMode: TagJoinMode.Public,
    color: null,
    memberCount: 2,
    disbandedAt: null,
    ...over,
});

const makeUser = (id: bigint, tag: bigint | null): MongoUser => ({
    id,
    username: `user${id}`,
    tag,
    role: UserRole.User,
    badges: 0,
    avatar: null,
    banned: null,
});

/**
 * In-memory stand-ins, in the style of game/service.test.ts.
 *
 * The important part is that `updateOne` honours its filter - conditional
 * writes are how membership changes stay atomic, so a stand-in that ignored
 * the filter would make every race test pass vacuously.
 */
function makeApp(
    tags: MongoTag[],
    users: MongoUser[],
    reqs: MongoTagRequest[] = [],
) {
    const tagStore = new Map(tags.map((tag) => [tag._id, tag]));
    const userStore = new Map(users.map((user) => [user.id, user]));
    const reqStore = new Map(reqs.map((item) => [item._id, item]));
    const invalidated: MongoUser[] = [];

    const matches = (
        doc: Record<string, unknown>,
        filter: Record<string, unknown>,
    ) => Object.entries(filter).every(([key, value]) => doc[key] === value);

    // Mongo-shaped: still what `tags`/`tagRequests` speak - neither is ported.
    const update = <T extends { _id: bigint }>(
        store: Map<bigint, T>,
        filter: Record<string, unknown>,
        change: { $set?: object; $inc?: Record<string, number> },
    ) => {
        const current = store.get(filter._id as bigint);
        if (!current || !matches(current as never, filter)) return null;

        const next = { ...current, ...change.$set } as T;

        const before = current as unknown as Record<string, number>;

        for (const [key, by] of Object.entries(change.$inc ?? {})) {
            (next as unknown as Record<string, number>)[key] =
                (before[key] ?? 0) + by;
        }

        store.set(next._id, next);
        return next;
    };

    // Flat, `id`-keyed: what `BaseRepository`/`UserRepository` speak now.
    const updateUser = (
        filter: Record<string, unknown>,
        change: Partial<MongoUser>,
    ) => {
        const current = userStore.get(filter.id as bigint);
        if (!current || !matches(current as never, filter)) return null;

        const next = { ...current, ...change };
        userStore.set(next.id, next);
        return next;
    };

    const app = {
        log: { info() {}, warn() {}, error() {} },
        repository: {
            tags: {
                findById: async (_id: bigint) => tagStore.get(_id) ?? null,
                updateOne: async (filter: never, change: never) =>
                    update(tagStore, filter, change),
                bumpMembers: async (_id: bigint, by: number) =>
                    update(tagStore, { _id }, { $inc: { memberCount: by } }),
                syncMembers: async (_id: bigint, memberCount: number) =>
                    update(tagStore, { _id }, { $set: { memberCount } }),
            },
            users: {
                findById: async (id: bigint) => userStore.get(id) ?? null,
                updateOne: async (
                    filter: Record<string, unknown>,
                    change: Partial<MongoUser>,
                ) => updateUser(filter, change),
                /* Records what was handed to it. A bulk write bypasses the
                 * repository cache, so anything that issues one has to say
                 * which documents went stale - and the point of asserting on
                 * this is that forgetting leaves a member unable to leave,
                 * rejoin or found a tag for a full TTL. */
                invalidate: (documents: MongoUser[]) =>
                    invalidated.push(...documents),
                findMany: async (filter: { tag: bigint }) =>
                    [...userStore.values()].filter(
                        (user) => user.tag === filter.tag,
                    ),
                countDocuments: async (filter: { tag: bigint }) =>
                    [...userStore.values()].filter(
                        (user) => user.tag === filter.tag,
                    ).length,
                clearTagForMembers: async (tag: bigint) => {
                    let modifiedCount = 0;

                    for (const [id, user] of userStore) {
                        if (user.tag !== tag) continue;

                        userStore.set(id, { ...user, tag: null });
                        modifiedCount++;
                    }

                    return modifiedCount;
                },
            },
            tagRequests: {
                findPendingFor: async (tag: bigint, user: bigint) =>
                    [...reqStore.values()].find(
                        (item) =>
                            item.tag === tag &&
                            item.user === user &&
                            item.status === TagRequestStatus.Pending,
                    ) ?? null,
                create: async (tag: bigint, user: bigint) => {
                    const item: MongoTagRequest = {
                        _id: BigInt(reqStore.size + 100),
                        tag,
                        user,
                        status: TagRequestStatus.Pending,
                        resolvedAt: null,
                        resolvedBy: null,
                    };

                    reqStore.set(item._id, item);
                    return item;
                },
                resolve: async (
                    _id: bigint,
                    status: TagRequestStatus,
                    resolvedBy: bigint | null,
                ) =>
                    update(
                        reqStore,
                        { _id, status: TagRequestStatus.Pending },
                        {
                            $set: {
                                status,
                                resolvedAt: new Date(),
                                resolvedBy,
                            },
                        },
                    ),
                cancelAllFor: async (tag: bigint) => {
                    let modified = 0;

                    for (const [_id, item] of reqStore) {
                        if (
                            item.tag !== tag ||
                            item.status !== TagRequestStatus.Pending
                        )
                            continue;

                        reqStore.set(_id, {
                            ...item,
                            status: TagRequestStatus.Cancelled,
                        });
                        modified++;
                    }

                    return modified;
                },
            },
        },
    } as unknown as FastifyInstance;

    return { app, tagStore, userStore, reqStore, invalidated };
}

describe("tag membership", () => {
    test("joins a public tag instantly and counts the member", async () => {
        const { app, tagStore, userStore } = makeApp(
            [makeTag({ memberCount: 1 })],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
        );

        const joined = await join(app, makeTag({ memberCount: 1 }), OUTSIDER);

        expect(joined).toBe(true);
        expect(userStore.get(OUTSIDER)!.tag).toBe(10n);
        expect(tagStore.get(10n)!.memberCount).toBe(2);
    });

    test("files a request instead of joining a request-only tag", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
        );

        const joined = await join(app, tag, OUTSIDER);

        expect(joined).toBe(false);
        // Nothing moved until the owner accepts.
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
        expect(tagStore.get(10n)!.memberCount).toBe(1);
        expect(reqStore.size).toBe(1);
    });

    test("refuses to join while already in a tag", async () => {
        const tag = makeTag();
        const { app } = makeApp([tag], [makeUser(OUTSIDER, 99n)]);

        expect(join(app, tag, OUTSIDER)).rejects.toThrow(
            "Leave your current tag first",
        );
    });

    test("refuses a second pending request for the same tag", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app } = makeApp(
            [tag],
            [makeUser(OUTSIDER, null)],
            [
                {
                    _id: 100n,
                    tag: 10n,
                    user: OUTSIDER,
                    status: TagRequestStatus.Pending,
                    resolvedAt: null,
                    resolvedBy: null,
                },
            ],
        );

        expect(join(app, tag, OUTSIDER)).rejects.toThrow("pending request");
    });

    test("will not let the owner leave", async () => {
        const tag = makeTag();
        const { app, userStore } = makeApp([tag], [makeUser(OWNER, 10n)]);

        expect(removeMember(app, tag, OWNER)).rejects.toThrow(
            "Transfer the tag or disband it",
        );

        // An ownerless tag is unadministrable, so nothing may have moved.
        expect(userStore.get(OWNER)!.tag).toBe(10n);
    });

    test("refuses to remove someone who is not in the tag", async () => {
        const tag = makeTag();
        const { app } = makeApp([tag], [makeUser(OUTSIDER, null)]);

        expect(removeMember(app, tag, OUTSIDER)).rejects.toThrow(
            "not in this tag",
        );
    });

    test("removes a member and decrements the count", async () => {
        const tag = makeTag({ memberCount: 2 });
        const { app, tagStore, userStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        await removeMember(app, tag, MEMBER);

        expect(userStore.get(MEMBER)!.tag).toBeNull();
        expect(tagStore.get(10n)!.memberCount).toBe(1);
    });
});

describe("tag disband", () => {
    test("frees the name, empties the tag and cancels what was pending", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
            [
                {
                    _id: 100n,
                    tag: 10n,
                    user: OUTSIDER,
                    status: TagRequestStatus.Pending,
                    resolvedAt: null,
                    resolvedBy: null,
                },
            ],
        );

        await disband(app, tag);

        const after = tagStore.get(10n)!;

        // Soft delete: the document survives so historical pixels still resolve.
        expect(after.disbandedAt).toBeInstanceOf(Date);
        expect(after.name).toBe("void");
        expect(after.memberCount).toBe(0);

        expect(userStore.get(OWNER)!.tag).toBeNull();
        expect(userStore.get(MEMBER)!.tag).toBeNull();
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Cancelled);
    });

    test("drops every ex-member from the repository cache", async () => {
        /* Clearing the members is an updateMany, which goes straight to the
         * driver and leaves the cache holding documents that still name the
         * disbanded tag. Until this eviction, the owner's own profile kept
         * showing it, founding a new tag was refused as AlreadyInTag, and
         * leaving failed because the database already said they had - for a
         * full cache TTL, with nothing they could do about it. */
        const tag = makeTag();
        const { app, invalidated } = makeApp(
            [tag],
            [
                makeUser(OWNER, 10n),
                makeUser(MEMBER, 10n),
                makeUser(OUTSIDER, null),
            ],
        );

        await disband(app, tag);

        expect(invalidated.map((user) => user.id).sort()).toEqual([
            OWNER,
            MEMBER,
        ]);

        // Read before the write, or the eviction misses the secondary keys.
        expect(invalidated.every((user) => user.tag === 10n)).toBe(true);
    });
});

describe("tag transfer", () => {
    test("hands the tag to a member", async () => {
        const tag = makeTag();
        const { app, tagStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        await transfer(app, tag, MEMBER);

        expect(tagStore.get(10n)!.owner).toBe(MEMBER);
        // creator is history and must survive the handover.
        expect(tagStore.get(10n)!.creator).toBe(OWNER);
    });

    test("refuses to hand the tag to a non-member", async () => {
        const tag = makeTag();
        const { app } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
        );

        expect(transfer(app, tag, OUTSIDER)).rejects.toThrow(
            "only transfer a tag to one of its members",
        );
    });
});

describe("tag requests", () => {
    const pending = (over: Partial<MongoTagRequest> = {}): MongoTagRequest => ({
        _id: 100n,
        tag: 10n,
        user: OUTSIDER,
        status: TagRequestStatus.Pending,
        resolvedAt: null,
        resolvedBy: null,
        ...over,
    });

    test("accepting moves the applicant in", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        const joined = await acceptRequest(app, tag, 100n, OWNER);

        expect(joined).toBe(true);
        expect(userStore.get(OUTSIDER)!.tag).toBe(10n);
        expect(tagStore.get(10n)!.memberCount).toBe(2);
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Accepted);
    });

    test("only one of two racing accepts can win", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, tagStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        await acceptRequest(app, tag, 100n, OWNER);

        // The request is claimed conditionally, so the second attempt 409s
        // rather than counting the member twice.
        expect(acceptRequest(app, tag, 100n, OWNER)).rejects.toThrow(
            "already been handled",
        );
        expect(tagStore.get(10n)!.memberCount).toBe(2);
    });

    test("resolves but does not move an applicant who joined elsewhere", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, 99n)],
            [pending()],
        );

        const joined = await acceptRequest(app, tag, 100n, OWNER);

        expect(joined).toBe(false);
        // Their real membership is untouched, and nothing is miscounted.
        expect(userStore.get(OUTSIDER)!.tag).toBe(99n);
        expect(tagStore.get(10n)!.memberCount).toBe(1);
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Accepted);
    });

    test("rejecting leaves the applicant free to apply again", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        await rejectRequest(app, 100n, OWNER);

        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Rejected);
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();

        // Not Pending any more, so the partial unique index allows a re-apply.
        await expect(join(app, tag, OUTSIDER)).resolves.toBe(false);
    });

    test("the applicant can withdraw, and apply again afterwards", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        await cancelRequest(app, tag, OUTSIDER);

        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Cancelled);
        /* Themselves, which is what tells this apart from the disband sweep -
         * that one resolves the same rows with `resolvedBy: null`. */
        expect(reqStore.get(100n)!.resolvedBy).toBe(OUTSIDER);
        // Withdrawing an application was never a membership change.
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();

        await expect(join(app, tag, OUTSIDER)).resolves.toBe(false);
    });

    test("withdrawing without an application outstanding is refused", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
        );

        expect(cancelRequest(app, tag, OUTSIDER)).rejects.toThrow(
            "no pending request",
        );
    });

    /* The owner accepting between the read and the conditional write. The
     * cancel must not undo it - the applicant is already a member by then. */
    test("a withdraw that loses to an accept is refused", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, reqStore, userStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        await acceptRequest(app, tag, 100n, OWNER);

        expect(cancelRequest(app, tag, OUTSIDER)).rejects.toThrow(
            "no pending request",
        );
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Accepted);
        expect(userStore.get(OUTSIDER)!.tag).toBe(10n);
    });
});

describe("reconcileMembers", () => {
    test("repairs a member count that drifted", async () => {
        // What a crash between the membership write and the $inc leaves behind.
        const tag = makeTag({ memberCount: 7 });
        const { app, tagStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        const fixed = await reconcileMembers(app, tag);

        expect(fixed.memberCount).toBe(2);
        expect(tagStore.get(10n)!.memberCount).toBe(2);
    });

    test("leaves an accurate count alone", async () => {
        const tag = makeTag({ memberCount: 2 });
        const { app } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        expect((await reconcileMembers(app, tag)).memberCount).toBe(2);
    });
});
