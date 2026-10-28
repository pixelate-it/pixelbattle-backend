import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { UserRole, type MongoUser } from "@modules/users";
import {
    TagJoinMode,
    TagRequestStatus,
    type MongoTag,
    type MongoTagRequest,
} from "./entity";
import { config } from "@core/config";
import { GameStatus } from "@modules/game/entity";
import {
    AlreadyInTagError,
    ApplicantTransferClosedError,
    TransferWindowClosedError,
} from "./errors";
import {
    acceptRequest,
    addMember,
    cancelRequest,
    disband,
    join,
    reconcileMembers,
    rejectRequest,
    removeMember,
    transfer,
    transferClosesAt,
} from "./service";

const OWNER = 1n;
const MEMBER = 2n;
const OUTSIDER = 3n;

const makeTag = (over: Partial<MongoTag> = {}): MongoTag => ({
    id: 10n,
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
    badges: "0",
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
    /* The running season, for the transfer window. Absent, no season runs
     * and the window never applies - which is what every test predating it
     * assumes. */
    season?: {
        startedAt: Date;
        played: Map<bigint, bigint>;
        // The season's pinned window; absent, the config's.
        transferWindowMs?: number;
    },
) {
    const tagStore = new Map(tags.map((tag) => [tag.id, tag]));
    const userStore = new Map(users.map((user) => [user.id, user]));
    const reqStore = new Map(reqs.map((item) => [item.id, item]));
    const invalidated: MongoUser[] = [];

    const matches = (
        doc: Record<string, unknown>,
        filter: Record<string, unknown>,
    ) => Object.entries(filter).every(([key, value]) => doc[key] === value);

    // Flat, `id`-keyed: what BaseRepository speaks for every ported module now.
    const update = <T extends { id: bigint }>(
        store: Map<bigint, T>,
        filter: Record<string, unknown>,
        change: Partial<T>,
    ) => {
        const current = store.get(filter.id as bigint);
        if (!current || !matches(current as never, filter)) return null;

        const next = { ...current, ...change };
        store.set(next.id, next);
        return next;
    };

    const app = {
        log: { info() {}, warn() {}, error() {} },
        game: {
            status: season ? GameStatus.Running : GameStatus.Ended,
            startedAt: season?.startedAt ?? null,
            startsAt: season?.startedAt ?? new Date(0),
            tagsEnabled: true,
            territoryRules: {
                ...config.territories,
                transferWindowMs:
                    season?.transferWindowMs ??
                    config.territories.transferWindowMs,
            },
        },
        stats: {
            live: {
                lastTagOf: (user: bigint) => season?.played.get(user) ?? null,
            },
        },
        repository: {
            tags: {
                findById: async (id: bigint) => tagStore.get(id) ?? null,
                // Mirrors the real repository: a live tag by id, or null if
                // it never existed or has been disbanded.
                findLive: async (id: bigint) => {
                    const tag = tagStore.get(id);
                    return tag && tag.disbandedAt === null ? tag : null;
                },
                updateOne: async (
                    filter: Record<string, unknown>,
                    change: Partial<MongoTag>,
                ) => update(tagStore, filter, change),
                bumpMembers: async (id: bigint, by: number) => {
                    const current = tagStore.get(id);
                    if (!current) return null;

                    const next = {
                        ...current,
                        memberCount: current.memberCount + by,
                    };
                    tagStore.set(id, next);
                    return next;
                },
                // Mirrors the real repository: counted in the write itself,
                // and never onto a disbanded tag.
                syncMembers: async (id: bigint) =>
                    update(
                        tagStore,
                        { id, disbandedAt: null },
                        {
                            memberCount: [...userStore.values()].filter(
                                (user) => user.tag === id,
                            ).length,
                        },
                    ),
                // Mirrors the real repository's one-statement guard: the tag
                // must be live *and* the target must still be its member at
                // the moment of the write, not at some earlier read.
                transferOwnership: async (
                    id: bigint,
                    target: bigint,
                    owner: bigint,
                ) => {
                    if (userStore.get(target)?.tag !== id) return null;

                    return update(
                        tagStore,
                        { id, disbandedAt: null, owner },
                        { owner: target },
                    );
                },
            },
            users: {
                findById: async (id: bigint) => userStore.get(id) ?? null,
                updateOne: async (
                    filter: Record<string, unknown>,
                    change: Partial<MongoUser>,
                ) => update(userStore, filter, change),
                // Mirrors the real repository: ownership is read at the write.
                leaveTag: async (user: bigint, tag: bigint) => {
                    const locked = tagStore.get(tag);
                    if (locked?.owner === user && !locked.disbandedAt)
                        return "owner";
                    return update(userStore, { id: user, tag }, { tag: null });
                },
                // Mirrors the real repository's one-statement guard: succeeds
                // only if the user is still tagless *and* the tag is still
                // live, so a disband racing this can never leave a member
                // stuck on a tag nobody can ever surface again.
                claimTagMembership: async (user: bigint, tag: bigint) => {
                    const targetUser = userStore.get(user);
                    const targetTag = tagStore.get(tag);
                    if (!targetUser || targetUser.tag !== null) return null;
                    if (!targetTag || targetTag.disbandedAt !== null)
                        return null;

                    const next = { ...targetUser, tag };
                    userStore.set(user, next);
                    return next;
                },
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
                // Mirrors the real repository method: reads its own members
                // and invalidates them, rather than leaving that to the
                // caller - see users/repository.ts's own note.
                clearTagForMembers: async (tag: bigint) => {
                    const members = [...userStore.values()].filter(
                        (user) => user.tag === tag,
                    );

                    for (const user of members) {
                        userStore.set(user.id, { ...user, tag: null });
                    }

                    invalidated.push(...members);

                    return members.length;
                },
            },
            tagRequests: {
                findById: async (id: bigint) => reqStore.get(id) ?? null,
                findPendingFor: async (tag: bigint, user: bigint) =>
                    [...reqStore.values()].find(
                        (item) =>
                            item.tag === tag &&
                            item.user === user &&
                            item.status === TagRequestStatus.Pending,
                    ) ?? null,
                create: async (tag: bigint, user: bigint) => {
                    const item: MongoTagRequest = {
                        id: BigInt(reqStore.size + 100),
                        tag,
                        user,
                        status: TagRequestStatus.Pending,
                        resolvedAt: null,
                        resolvedBy: null,
                    };

                    reqStore.set(item.id, item);
                    return item;
                },
                resolve: async (
                    tag: bigint,
                    id: bigint,
                    status: TagRequestStatus,
                    resolvedBy: bigint | null,
                ) =>
                    update(
                        reqStore,
                        { id, tag, status: TagRequestStatus.Pending },
                        { status, resolvedAt: new Date(), resolvedBy },
                    ),
                cancelAllFor: async (tag: bigint) => {
                    let modified = 0;

                    for (const [id, item] of reqStore) {
                        if (
                            item.tag !== tag ||
                            item.status !== TagRequestStatus.Pending
                        )
                            continue;

                        reqStore.set(id, {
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
                    id: 100n,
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

    /* A disband is three statements, and one failing past the first left
     * members pointing at a dead tag - unable to join or found another, and
     * with leaving refused too, stuck until somebody edited the database. */
    test("lets anyone out of a disbanded tag, its owner included", async () => {
        const tag = makeTag({ disbandedAt: new Date(), memberCount: 0 });
        const { app, tagStore, userStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        await removeMember(app, tag, MEMBER);
        await removeMember(app, tag, OWNER);

        expect(userStore.get(MEMBER)!.tag).toBeNull();
        expect(userStore.get(OWNER)!.tag).toBeNull();
        // Zeroed by the disband, and not taken below that.
        expect(tagStore.get(10n)!.memberCount).toBe(0);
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
                    id: 100n,
                    tag: 10n,
                    user: OUTSIDER,
                    status: TagRequestStatus.Pending,
                    resolvedAt: null,
                    resolvedBy: null,
                },
            ],
        );

        await disband(app, tag, OWNER);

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

        await disband(app, tag, OWNER);

        expect(invalidated.map((user) => user.id).sort()).toEqual([
            OWNER,
            MEMBER,
        ]);

        // Read before the write, or the eviction misses the secondary keys.
        expect(invalidated.every((user) => user.tag === 10n)).toBe(true);
    });

    /**
     * The race this guards: `join()`'s own best-effort `findLive` check (see
     * its comment) narrows this window but cannot close it - only the actual
     * membership write can. `addMember` is called directly here, bypassing
     * that check, to land exactly in the gap it cannot cover: the tag is
     * already disbanded by the time the membership write itself runs.
     */
    test("refuses to add a member to a tag disbanded in the same window", async () => {
        const tag = makeTag();
        const { app, tagStore, userStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
        );

        await disband(app, tag, OWNER);

        expect(addMember(app, tag.id, OUTSIDER)).rejects.toBeInstanceOf(
            AlreadyInTagError,
        );

        // The membership never took, and the (already zeroed) count wasn't
        // bumped back up over it.
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
        expect(tagStore.get(10n)!.memberCount).toBe(0);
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

    /* Regression: the membership was only read, then the owner written with
     * nothing but `disbandedAt` in the filter - so a target who left between
     * the two became the owner of a tag they were no longer in. */
    test("refuses a target who leaves while the transfer is in flight", async () => {
        const tag = makeTag();
        const { app, tagStore, userStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n)],
        );

        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const findById = app.repository.users.findById;
        app.repository.users.findById = async (id: bigint) => {
            const user = await findById(id);
            await gate;
            return user;
        };

        const transferring = transfer(app, tag, MEMBER);

        app.repository.users.findById = findById;
        await removeMember(app, tag, MEMBER);
        release();

        await expect(transferring).rejects.toThrow(
            "only transfer a tag to one of its members",
        );
        expect(tagStore.get(10n)!.owner).toBe(OWNER);
        expect(userStore.get(MEMBER)!.tag).toBeNull();
    });

    /* The route checks ownership against a cached row, so two transfers
     * from one owner both passed it and the second overrode the first after
     * its target had been told they owned the tag. */
    test("refuses a transfer by an owner who has since handed the tag on", async () => {
        const tag = makeTag();
        const third = OUTSIDER;
        const { app, tagStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(MEMBER, 10n), makeUser(third, 10n)],
        );

        await transfer(app, tag, MEMBER);

        // The same stale copy of the tag, as the second request saw it.
        await expect(transfer(app, tag, third)).rejects.toThrow(
            "Only the tag owner can do that",
        );
        expect(tagStore.get(10n)!.owner).toBe(MEMBER);
    });
});

describe("tag requests", () => {
    const pending = (over: Partial<MongoTagRequest> = {}): MongoTagRequest => ({
        id: 100n,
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

    test("cannot accept another tag's pending request by guessing its id", async () => {
        // The request belongs to tag 10n; a second tag's owner must not be
        // able to resolve it just by knowing its id - see resolve()'s `tag`
        // filter.
        const home = makeTag({ id: 10n, owner: OWNER, memberCount: 1 });
        const other = makeTag({
            id: 20n,
            owner: MEMBER,
            memberCount: 1,
            name: "other",
        });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [home, other],
            [
                makeUser(OWNER, 10n),
                makeUser(MEMBER, 20n),
                makeUser(OUTSIDER, null),
            ],
            [pending({ tag: 10n })],
        );

        await expect(acceptRequest(app, other, 100n, MEMBER)).rejects.toThrow(
            "already been handled",
        );

        // Neither the request nor the outsider's membership moved.
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Pending);
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
        expect(tagStore.get(20n)!.memberCount).toBe(1);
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

    /**
     * The race this guards: a disband's own sweep (`cancelAllFor`) would
     * normally cancel this same pending request, which is what the *other*
     * protection here already covers. This test instead lands in the gap
     * between disband's two writes - the tag is already marked disbanded,
     * but the sweep has not reached this particular request yet - which
     * only the membership write's own liveness check can catch.
     */
    test("resolves but does not move an applicant into a tag disbanded in the same window", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request, memberCount: 1 });
        const { app, tagStore, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        // Simulates disband()'s first write having landed without its
        // cancelAllFor sweep having reached this request yet.
        tagStore.set(10n, { ...tag, disbandedAt: new Date() });

        const joined = await acceptRequest(app, tag, 100n, OWNER);

        expect(joined).toBe(false);
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
        expect(tagStore.get(10n)!.memberCount).toBe(1);
        // The request itself still resolves - it's the membership write that
        // refuses, same as the "joined elsewhere" case above.
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Accepted);
    });

    test("rejecting leaves the applicant free to apply again", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app, userStore, reqStore } = makeApp(
            [tag],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending()],
        );

        await rejectRequest(app, tag, 100n, OWNER);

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

describe("transfer window", () => {
    const OTHER_TAG = 20n;
    const window = config.territories.transferWindowMs;

    /** A season that started long enough ago for the window to be shut. */
    const closed = (played: [bigint, bigint][]) => ({
        startedAt: new Date(Date.now() - window - 60_000),
        played: new Map(played),
    });

    /** The tag the outsider painted for - live unless a test says otherwise. */
    const other = (over: Partial<MongoTag> = {}) =>
        makeTag({ id: OTHER_TAG, name: "other", owner: MEMBER, ...over });

    test("refuses a player who painted for another tag", async () => {
        const { app, userStore } = makeApp(
            [makeTag(), other()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            closed([[OUTSIDER, OTHER_TAG]]),
        );

        await expect(join(app, makeTag(), OUTSIDER)).rejects.toThrow(
            TransferWindowClosedError,
        );
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
    });

    /* A request the owner could never accept would only sit in their queue. */
    test("refuses the request too, not only an instant join", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const { app, reqStore } = makeApp(
            [tag, other()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            closed([[OUTSIDER, OTHER_TAG]]),
        );

        await expect(join(app, tag, OUTSIDER)).rejects.toThrow(
            TransferWindowClosedError,
        );
        expect(reqStore.size).toBe(0);
    });

    test("lets a newcomer in whenever", async () => {
        const { app, userStore } = makeApp(
            [makeTag()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            closed([]),
        );

        expect(await join(app, makeTag(), OUTSIDER)).toBe(true);
        expect(userStore.get(OUTSIDER)!.tag).toBe(10n);
    });

    test("lets a player back into the tag they played for", async () => {
        const { app } = makeApp(
            [makeTag()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            closed([[OUTSIDER, 10n]]),
        );

        expect(await join(app, makeTag(), OUTSIDER)).toBe(true);
    });

    /* The team they committed to is gone. Without this the one tag they
     * could join was one nobody can join, and an owner could strand a whole
     * roster for the season by disbanding. */
    test("frees a player whose tag has been disbanded", async () => {
        const { app, userStore } = makeApp(
            [makeTag(), other({ disbandedAt: new Date() })],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            closed([[OUTSIDER, OTHER_TAG]]),
        );

        expect(await join(app, makeTag(), OUTSIDER)).toBe(true);
        expect(userStore.get(OUTSIDER)!.tag).toBe(10n);
    });

    test("is open while the window lasts", async () => {
        const { app } = makeApp(
            [makeTag()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            {
                startedAt: new Date(Date.now() - window + 60_000),
                played: new Map([[OUTSIDER, OTHER_TAG]]),
            },
        );

        expect(await join(app, makeTag(), OUTSIDER)).toBe(true);
    });

    /* The window is the season's own. Read from the environment, a variable
     * changed mid-season and a restart reopened or shut it under everybody. */
    test("goes by the window the season was created with", async () => {
        const { app } = makeApp(
            [makeTag(), other()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [],
            {
                // Open by the config's window, shut by the season's.
                startedAt: new Date(Date.now() - window + 60_000),
                played: new Map([[OUTSIDER, OTHER_TAG]]),
                transferWindowMs: 30_000,
            },
        );

        await expect(join(app, makeTag(), OUTSIDER)).rejects.toThrow(
            TransferWindowClosedError,
        );
    });

    /* Refused before the claim, so the owner can still reject it rather than
     * find it resolved as accepted with nobody moved. */
    test("leaves a request pending when the owner cannot accept it", async () => {
        const tag = makeTag({ joinMode: TagJoinMode.Request });
        const pending: MongoTagRequest = {
            id: 100n,
            tag: 10n,
            user: OUTSIDER,
            status: TagRequestStatus.Pending,
            resolvedAt: null,
            resolvedBy: null,
        };
        const { app, reqStore, userStore } = makeApp(
            [tag, other()],
            [makeUser(OWNER, 10n), makeUser(OUTSIDER, null)],
            [pending],
            closed([[OUTSIDER, OTHER_TAG]]),
        );

        // Worded for the owner, who is not the one who played elsewhere.
        await expect(acceptRequest(app, tag, 100n, OWNER)).rejects.toThrow(
            ApplicantTransferClosedError,
        );
        expect(reqStore.get(100n)!.status).toBe(TagRequestStatus.Pending);
        expect(userStore.get(OUTSIDER)!.tag).toBeNull();
    });

    test("says nothing when no season is running", () => {
        const { app } = makeApp([makeTag()], [makeUser(OUTSIDER, null)]);

        expect(transferClosesAt(app)).toBeNull();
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
