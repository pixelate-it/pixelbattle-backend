import type { FastifyInstance } from "fastify";
import { isDuplicateKeyError } from "@core/database";
import {
    AlreadyInTagError,
    NotTagMemberError,
    NotTagOwnerError,
    TagDisbandedError,
    TagJoinModeError,
    TagOwnerCannotLeaveError,
    TagRequestMissingError,
    TagRequestPendingError,
    TagRequestResolvedError,
    TagTransferTargetError,
    TransferWindowClosedError,
    ApplicantTransferClosedError,
} from "./errors";
import { GameStatus } from "@modules/game/entity";
import { rulesFor } from "@modules/territories";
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

/**
 * When the running season's transfer window closes, or null when there is no
 * window to enforce - between seasons, or in one without the tag war.
 */
export function transferClosesAt(app: FastifyInstance): number | null {
    const game = app.game;

    if (game.status !== GameStatus.Running || game.tagsEnabled === false)
        return null;

    /* The season's own window, not the environment's - see
     * `TerritoryRules.transferWindowMs`. */
    const started = game.startedAt ?? game.startsAt;
    return started.getTime() + rulesFor(game).transferWindowMs;
}

/**
 * Refuses a move into `target` (null: a tag about to be founded) once the
 * transfer window has closed, for anyone who has already painted under a
 * different tag this season.
 *
 * Judged by the tag they last *painted* under, not the one they are in: it is
 * the playing that commits a player, and someone who joined and never placed
 * a pixel has not been part of anybody's war. Going back to the tag they
 * played for is always allowed.
 *
 * So is anything at all once that tag is disbanded: the team the player was
 * committed to no longer exists, and without this its painters could join
 * nothing for the rest of the season - the one tag allowed being one nobody
 * can join - which also let an owner strand a whole roster by disbanding.
 *
 * Players with no pixel left on the canvas are only known once a boot's
 * replay has merged; until then they read as never having played. That is
 * seconds after a restart, and accepted.
 *
 * `applicant` is for an owner accepting `user`'s request: the refusal is
 * worded for whoever asked, and that is not the player it is about.
 */
export async function assertTransferOpen(
    app: FastifyInstance,
    user: bigint,
    target: bigint | null,
    applicant = false,
) {
    const closesAt = transferClosesAt(app);
    if (closesAt === null || Date.now() < closesAt) return;

    const played = app.stats?.live.lastTagOf(user) ?? null;
    if (played === null || played === target) return;

    const tag = await app.repository.tags.findById(played);
    if (!tag || tag.disbandedAt !== null) return;

    throw applicant
        ? new ApplicantTransferClosedError(closesAt, played)
        : new TransferWindowClosedError(closesAt, played);
}

/** The live number of members, measured rather than cached. */
export async function countMembers(app: FastifyInstance, tag: bigint) {
    return app.repository.users.countDocuments({ tag });
}

/**
 * Measures the true member count and repairs the cached one if it drifted.
 *
 * Called from the single-tag route, which is already loading the tag - so the
 * advisory counter gets a free correction every time anyone looks at it.
 */
export async function reconcileMembers(app: FastifyInstance, tag: MongoTag) {
    const memberCount = await countMembers(app, tag.id);

    if (memberCount === tag.memberCount) return tag;

    app.log.warn(
        { tag: tag.id.toString(), was: tag.memberCount, now: memberCount },
        "tag.member_count_drifted",
    );

    return (await app.repository.tags.syncMembers(tag.id)) ?? tag;
}

/** Puts a user straight into a tag. Callers enforce the join policy. */
export async function addMember(
    app: FastifyInstance,
    tag: bigint,
    user: bigint,
) {
    const moved = await app.repository.users.claimTagMembership(user, tag);

    // Either they joined something else between the check and here, or the
    // tag was disbanded in the same window - claimTagMembership's own guard
    // can't tell the two apart, and doesn't need to: either way the
    // membership never took.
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
    /* For a request too, not only an instant join: a request the owner could
     * never accept would only sit in their queue. */
    await assertTransferOpen(app, user, tag.id);

    if (tag.joinMode === TagJoinMode.Public) {
        await addMember(app, tag.id, user);
        return true;
    }

    const current = await app.repository.users.findById(user);
    if (current?.tag) throw new AlreadyInTagError();

    const existing = await app.repository.tagRequests.findPendingFor(
        tag.id,
        user,
    );
    if (existing) throw new TagRequestPendingError();

    // Narrows, rather than closes, a race with a concurrent disband: a
    // request row has no way to condition its insert on another table's row
    // state, so this is a best-effort re-check, not an atomic guarantee -
    // same as the transfer() write above needing its own conditional update.
    // Without it, a request filed in the gap between disband()'s
    // cancelAllFor sweep and this insert would sit Pending forever under a
    // tag nobody can ever accept it into again.
    const live = await app.repository.tags.findLive(tag.id);
    if (!live) throw new TagDisbandedError(tag.name);

    try {
        await app.repository.tagRequests.create(tag.id, user);
    } catch (err) {
        // Two concurrent joins both miss findPendingFor above and race each
        // other into the partial unique index - concede to whichever one
        // actually landed rather than 500ing the loser.
        if (isDuplicateKeyError(err, "tag_requests_pending_uidx")) {
            throw new TagRequestPendingError();
        }
        throw err;
    }

    return false;
}

/** Removes a user from a tag. The owner is refused - see the error's note. */
export async function removeMember(
    app: FastifyInstance,
    tag: MongoTag,
    user: bigint,
) {
    // The early answer; `leaveTag` is what makes it hold - see there.
    if (tag.owner === user && !tag.disbandedAt)
        throw new TagOwnerCannotLeaveError();

    const moved = await app.repository.users.leaveTag(user, tag.id);

    if (moved === "owner") throw new TagOwnerCannotLeaveError();
    if (!moved) throw new NotTagMemberError();

    // A disbanded tag's count was zeroed with it.
    if (!tag.disbandedAt) await app.repository.tags.bumpMembers(tag.id, -1);

    return moved;
}

/**
 * Retires a tag: frees the name, empties it, and cancels what was outstanding.
 *
 * Soft delete - the document stays so historical pixels, recordings and season
 * stats keep resolving to a real name. See `MongoTag.disbandedAt`.
 *
 * `actor` and `viaModerator` exist for the log line alone: the webhook in
 * `delete.route.ts` already tells Discord about a moderator override, but
 * until now the structured log carried no actor at all, for either path - so
 * "who disbanded this" was only answerable for the moderator case, and only
 * by cross-referencing the webhook rather than the application's own logs.
 */
export async function disband(
    app: FastifyInstance,
    tag: MongoTag,
    actor: bigint,
    viaModerator = false,
) {
    /* First, so the name is released and no further join can land while the
     * members are being cleared. Only a live tag: a second disband in flight
     * (a double click) used to overwrite `disbandedAt` with a later time,
     * which is what the founding cooldown counts from. */
    const dissolved = await app.repository.tags.updateOne(
        { id: tag.id, disbandedAt: null },
        { disbandedAt: new Date(), memberCount: 0 },
    );

    if (!dissolved) throw new TagDisbandedError(tag.name);

    // Reads its own members and invalidates them - see the method's own note.
    const modifiedCount = await app.repository.users.clearTagForMembers(tag.id);

    const cancelled = await app.repository.tagRequests.cancelAllFor(tag.id);

    app.log.info(
        {
            tag: tag.id.toString(),
            name: tag.name,
            actor: actor.toString(),
            viaModerator,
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
    if (!member || member.tag !== tag.id) throw new TagTransferTargetError();

    /* The check above answers early with the right error; this write is what
     * makes it hold. It is conditional on the tag still being live and the
     * target still being a member, both in one statement - the target can
     * leave, or be kicked, between that read and here. */
    const updated = await app.repository.tags.transferOwnership(
        tag.id,
        target,
        tag.owner,
    );

    if (updated) return updated;

    const live = await app.repository.tags.findLive(tag.id);
    if (!live) throw new TagDisbandedError(tag.name);
    if (live.owner !== tag.owner) throw new NotTagOwnerError();

    throw new TagTransferTargetError();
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
    /* Before the claim, so a refusal leaves the request pending for the owner
     * to reject rather than resolving it as accepted with nobody moved. A
     * read ahead of the claim, so not atomic with it: an accept checked just
     * before the window closes can move the applicant just after. Accepted -
     * the claim follows within a round trip or two, and nothing re-checks it
     * (`join` is not on this path). */
    const pending = await app.repository.tagRequests.findById(requestId);
    if (pending && pending.tag === tag.id)
        await assertTransferOpen(app, pending.user, tag.id, true);

    const claimed = await app.repository.tagRequests.resolve(
        tag.id,
        requestId,
        TagRequestStatus.Accepted,
        owner,
    );

    if (!claimed) throw new TagRequestResolvedError();

    const moved = await app.repository.users.claimTagMembership(
        claimed.user,
        tag.id,
    );

    if (!moved) return false;

    await app.repository.tags.bumpMembers(tag.id, 1);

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
        tag.id,
        user,
    );
    if (!pending) throw new TagRequestMissingError();

    const claimed = await app.repository.tagRequests.resolve(
        tag.id,
        pending.id,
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
    tag: MongoTag,
    requestId: bigint,
    owner: bigint,
) {
    const claimed = await app.repository.tagRequests.resolve(
        tag.id,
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
