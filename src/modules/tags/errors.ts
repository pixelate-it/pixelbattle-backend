import { ApiError } from "@core/errors";

/** Someone else already holds this name, ignoring case. */
export class TagNameTakenError extends ApiError {
    public statusCode = 409;
    public message = "That tag name is already taken";
}

/** One tag per founder, so name-squatting costs an account each. */
export class TagAlreadyOwnedError extends ApiError {
    public statusCode = 409;
    public message = "You already own a tag";
}

/**
 * Founding again too soon after dissolving one.
 *
 * Disbanding frees the name immediately - that is the point of the partial
 * unique index - so without a cost attached, one account can cycle through
 * names indefinitely: take the one somebody wants, dissolve, take the next.
 * The one-tag-per-founder rule alone does not slow that down at all, since it
 * only bounds how many are held at once.
 */
export class TagDisbandCooldownError extends ApiError {
    public statusCode = 429;
    public message =
        "You disbanded a tag recently - wait before founding another";

    constructor(until: number) {
        super();
        this.data = { until };
    }
}

/**
 * Renaming again too soon after the last rename.
 *
 * Unlike `TagDisbandCooldownError` this never blocks a tag's first rename -
 * only a repeat within `config.tags.renameCooldownMs` of the last one - so the
 * honest typo/rebrand path stays free. See that error's own note for why
 * disbanding needs a cost at all.
 */
export class TagRenameCooldownError extends ApiError {
    public statusCode = 429;
    public message =
        "You renamed this tag recently - wait before renaming again";

    constructor(until: number) {
        super();
        this.data = { until };
    }
}

/** Acting on a tag you do not administer. */
export class NotTagOwnerError extends ApiError {
    public statusCode = 403;
    public message = "Only the tag owner can do that";
}

/** Joining or founding while already a member somewhere. */
export class AlreadyInTagError extends ApiError {
    public statusCode = 409;
    public message = "Leave your current tag first";
}

/** Leaving or being kicked out of a tag you are not in. */
export class NotTagMemberError extends ApiError {
    public statusCode = 409;
    public message = "That user is not in this tag";
}

/**
 * The owner tried to walk away.
 *
 * Allowing it would leave a tag nobody can administer - no way to accept
 * requests, rename, or disband it - so the exit is explicitly through transfer
 * or disband.
 */
export class TagOwnerCannotLeaveError extends ApiError {
    public statusCode = 409;
    public message = "Transfer the tag or disband it before leaving";
}

/** A second application while one is still outstanding. */
export class TagRequestPendingError extends ApiError {
    public statusCode = 409;
    public message = "You already have a pending request for this tag";
}

/** Applying to a tag anyone can simply join, or vice versa. */
export class TagJoinModeError extends ApiError {
    public statusCode = 409;
    public message: string;

    constructor(message: string) {
        super();
        this.message = message;
    }
}

/** The request was accepted or rejected by someone else first. */
export class TagRequestResolvedError extends ApiError {
    public statusCode = 409;
    public message = "That request has already been handled";
}

/**
 * Withdrawing an application that is not outstanding.
 *
 * Distinct from `TagRequestResolvedError` because the applicant is told
 * something different by each: that one says the owner got there first, this
 * one says there was never anything to withdraw - a second click on a button
 * that has already done its work, or a stale tab.
 */
export class TagRequestMissingError extends ApiError {
    public statusCode = 409;
    public message = "You have no pending request for this tag";
}

/** Handing a tag to someone who is not in it. */
export class TagTransferTargetError extends ApiError {
    public statusCode = 409;
    public message = "You can only transfer a tag to one of its members";
}

/**
 * Changing sides after the season's transfer window closed - see
 * `assertTransferOpen`. 409 rather than 403: nothing about who the caller is
 * forbids it, the state of the season does.
 */
export class TransferWindowClosedError extends ApiError {
    public statusCode = 409;
    public message =
        "The transfer window is closed - you have already played for another tag this season";

    constructor(closedAt: number, playedFor: bigint) {
        super();
        this.data = { closedAt, playedFor };
    }
}

/**
 * `TransferWindowClosedError`, met by a tag owner accepting somebody else's
 * request. A code of its own because the client words it from the code, and
 * "you have already played for another tag" told the owner about themselves.
 */
export class ApplicantTransferClosedError extends ApiError {
    public statusCode = 409;
    public message =
        "The transfer window is closed - this player has already played for another tag this season";

    constructor(closedAt: number, playedFor: bigint) {
        super();
        this.data = { closedAt, playedFor };
    }
}

/**
 * Fetching a tag by id that exists but has been dissolved.
 *
 * Distinct from `EntityNotFoundError`, which `requireTag` still throws for an
 * id that never existed - a disbanded tag's page is gone on purpose, not
 * missing, and the client has a specific message for that rather than a
 * generic "couldn't load" over a link that used to work.
 */
export class TagDisbandedError extends ApiError {
    public statusCode = 410;
    public message = "This tag has been disbanded";

    constructor(name: string | null) {
        super();
        this.data = { name };
    }
}
