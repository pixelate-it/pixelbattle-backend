import { ApiError } from "@core/errors";

export class AlreadyBannedError extends ApiError {
    public statusCode = 400;
    public message = "User is already banned";

    /** `until`: epoch ms the live ban ends, or null for a permanent one. */
    constructor(id: string, until: number | null) {
        super();
        this.data = { id, until };
    }
}

export class InvalidDateError extends ApiError {
    public statusCode = 400;
    public message = "Expiration date is less than current date";

    constructor(until: number) {
        super();
        this.data = { until };
    }
}

/**
 * The ban a lift was aimed at is no longer the one the player carries - a
 * newer ban replaced it while the request was in flight. Refused rather than
 * answered 204, so the moderator does not read "unbanned" off a player who is
 * still banned by somebody else's decision.
 */
export class BanChangedError extends ApiError {
    public statusCode = 409;
    public message = "The player's ban changed, reload and try again";

    constructor(id: string) {
        super();
        this.data = { id };
    }
}

export class NotAllowedError extends ApiError {
    public statusCode = 403;
    public message = "You are not allowed to ban this user";

    constructor(id: string) {
        super();
        this.data = { id };
    }
}
