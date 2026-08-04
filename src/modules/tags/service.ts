import type { FastifyInstance } from "fastify";
import {
    AlreadyInTagError,
    NotTagMemberError,
    TagJoinModeError,
    TagOwnerCannotLeaveError,
    TagRequestMissingError,
    TagRequestPendingError,
    TagRequestResolvedError,
    TagTransferTargetError,
} from "@core/errors/api";
import { TagJoinMode, TagRequestStatus, type MongoTag } from "./entity";

/**
 * Membership operations, kept out of the routes because each one is several
 * writes whose *order* matters.
 *
 * The rule throughout: **write the membership first, adjust the cached count
 * second.** A crash in between then leaves `memberCount` too high, which is
 * cosmetic and self-heals on the next detail read. The other order can leave a
 * user in a tag whose count says zero, which reads as data corruption.
 *
 * Membership writes are conditional (`{ tag: null }` to join, `{ tag: id }` to
 * leave) so they are atomic against a concurrent change, the same way
 * `GameService.start()` claims a game. A null return means the user moved
 * underneath us, never that the write silently did nothing.
 */

/** The live number of members, measured rather than cached. */
export async function countMembers(app: FastifyInstance, tag: bigint) {
    return app.repository.users.collection.countDocuments({ tag });
}

/**
 * Measures the true member count and repairs the cached one if it drifted.
 *
 * Called from the single-tag route, which is already loading the tag - so the
 * advisory counter gets a free correction every time anyone looks at it.
 */
export async function reconcileMembers(app: FastifyInstance, tag: MongoTag) {
    const memberCount = await countMembers(app, tag._id);

    if (memberCount === tag.memberCount) return tag;

    app.log.warn(
        { tag: tag._id.toString(), was: tag.memberCount, now: memberCount },
        "tag.member_count_drifted",
    );

    return (await app.repository.tags.syncMembers(tag._id, memberCount)) ?? tag;
}

/** Puts a user straight into a tag. Callers enforce the join policy. */
export async function addMember(
    app: FastifyInstance,
    tag: bigint,
    user: bigint,
) {
    const moved = await app.repository.users.updateOne(
        { _id: user, tag: null } as object,
        { $set: { tag } } as object,
    );

    // They joined something else between the check and here.
    if (!moved) throw new AlreadyInTagError();

    await app.repository.tags.bumpMembers(tag, 1);

    return moved;
}

/**
 * Joins a tag, or files a request when the tag asks for one.
 *
 * @returns whether the user is now a member. False means a request is pending.
 */
export async function join(
    app: FastifyInstance,
    tag: MongoTag,
    user: bigint,
): Promise<boolean> {
    if (tag.joinMode === TagJoinMode.Public) {
        await addMember(app, tag._id, user);
        return true;
    }

    const current = await app.repository.users.findById(user);
    if (current?.tag) throw new AlreadyInTagError();

    const existing = await app.repository.tagRequests.findPendingFor(
        tag._id,
        user,
    );
    if (existing) throw new TagRequestPendingError();

    await app.repository.tagRequests.create(tag._id, user);

    return false;
}

/** Removes a user from a tag. The owner is refused - see the error's note. */
export async function removeMember(
    app: FastifyInstance,
    tag: MongoTag,
    user: bigint,
) {
    if (tag.owner === user) throw new TagOwnerCannotLeaveError();

    const moved = await app.repository.users.updateOne(
        { _id: user, tag: tag._id } as object,
        { $set: { tag: null } } as object,
    );

    if (!moved) throw new NotTagMemberError();

    await app.repository.tags.bumpMembers(tag._id, -1);

    return moved;
}

/**
 * Retires a tag: frees the name, empties it, and cancels what was outstanding.
 *
 * Soft delete - the document stays so historical pixels, recordings and season
 * stats keep resolving to a real name. See `MongoTag.disbandedAt`.
 */
export async function disband(app: FastifyInstance, tag: MongoTag) {
    /* First, so the name is released and no further join can land while the
     * members are being cleared. */
    await app.repository.tags.updateOne({ _id: tag._id }, {
        $set: { disbandedAt: new Date(), memberCount: 0 },
    } as object);

    /* Read before the write, because the cache has to be evicted by document
     * and the secondary keys have to be the ones it is actually holding. */
    const members = await app.repository.users.collection
        .find({ tag: tag._id })
        .toArray();

    // BaseRepository has no updateMany, so this goes straight to the driver.
    const { modifiedCount } = await app.repository.users.collection.updateMany(
        { tag: tag._id },
        { $set: { tag: null } },
    );

    /* Which the cache never hears about. Without this every member - the owner
     * first among them - keeps reading back `tag: <disbanded id>` for a full
     * TTL: the profile still shows the tag, `POST /tags` refuses with
     * AlreadyInTag, and leaving fails because the database already says they
     * left. A minute of being unable to do anything about a tag that no longer
     * exists. */
    app.repository.users.invalidate(members);

    const cancelled = await app.repository.tagRequests.cancelAllFor(tag._id);

    app.log.info(
        {
            tag: tag._id.toString(),
            name: tag.name,
            members: modifiedCount,
            cancelled,
        },
        "tag.disbanded",
    );
}

/** Hands administration to an existing member. */
export async function transfer(
    app: FastifyInstance,
    tag: MongoTag,
    target: bigint,
) {
    const member = await app.repository.users.findById(target);

    // Otherwise a tag could be handed to a stranger, or to nobody at all.
    if (!member || member.tag !== tag._id) throw new TagTransferTargetError();

    return app.repository.tags.updateOne({ _id: tag._id }, {
        $set: { owner: target },
    } as object);
}

/**
 * Accepts a pending request.
 *
 * The request is claimed before the user is moved, so two owners racing on the
 * same request cannot both act. If the applicant joined somewhere else in the
 * meantime the request still resolves - it is stale either way - but they are
 * not moved, and the caller is told.
 *
 * @returns whether the applicant actually became a member.
 */
export async function acceptRequest(
    app: FastifyInstance,
    tag: MongoTag,
    requestId: bigint,
    owner: bigint,
): Promise<boolean> {
    const claimed = await app.repository.tagRequests.resolve(
        requestId,
        TagRequestStatus.Accepted,
        owner,
    );

    if (!claimed) throw new TagRequestResolvedError();

    const moved = await app.repository.users.updateOne(
        { _id: claimed.user, tag: null } as object,
        { $set: { tag: tag._id } } as object,
    );

    if (!moved) return false;

    await app.repository.tags.bumpMembers(tag._id, 1);

    return true;
}

/**
 * Withdraws the applicant's own outstanding request.
 *
 * Resolved to `Cancelled` rather than deleted, for the same reason the owner's
 * accept and reject are: the partial unique index only covers `Pending`, so a
 * resolved row costs nothing and leaves the queue auditable. `resolvedBy` is
 * the applicant themselves, which is what tells this apart from the disband
 * sweep - that one leaves it null.
 *
 * Conditional on the request still being pending, so an owner accepting at the
 * same moment cannot be undone by a cancel that started first.
 */
export async function cancelRequest(
    app: FastifyInstance,
    tag: MongoTag,
    user: bigint,
) {
    const pending = await app.repository.tagRequests.findPendingFor(
        tag._id,
        user,
    );
    if (!pending) throw new TagRequestMissingError();

    const claimed = await app.repository.tagRequests.resolve(
        pending._id,
        TagRequestStatus.Cancelled,
        user,
    );

    // The owner resolved it between the read and the write.
    if (!claimed) throw new TagRequestResolvedError();

    return claimed;
}

/** Rejects a pending request. Re-applying later is allowed. */
export async function rejectRequest(
    app: FastifyInstance,
    requestId: bigint,
    owner: bigint,
) {
    const claimed = await app.repository.tagRequests.resolve(
        requestId,
        TagRequestStatus.Rejected,
        owner,
    );

    if (!claimed) throw new TagRequestResolvedError();

    return claimed;
}

/** Guards a route that only makes sense for one join mode. */
export function requireJoinMode(tag: MongoTag, mode: TagJoinMode) {
    if (tag.joinMode === mode) return;

    throw new TagJoinModeError(
        mode === TagJoinMode.Request
            ? "This tag is open - join it directly"
            : "This tag requires a request",
    );
}
