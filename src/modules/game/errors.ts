import { ApiError } from "@core/errors";

export class EndedError extends ApiError {
    public statusCode = 400;
    public message = "Please wait for a new game";
}

/** The requested transition doesn't apply to the game's current status. */
export class InvalidGameStateError extends ApiError {
    public statusCode = 409;
    public message: string;

    constructor(message: string) {
        super();
        this.message = message;
    }
}

/**
 * Switching a mode on would resize the live canvas the moment it starts, and
 * the request did not say `"resize": true` - see `checkJoinSize`. Its own code
 * rather than an `InvalidGameState`, so a client can say what to do about it
 * instead of "this action is unavailable".
 */
export class ModeResizeRequiredError extends ApiError {
    public statusCode = 409;
    public message: string;

    constructor(mode: string, message: string) {
        super();
        this.message = message;
        this.data = { mode };
    }
}

/** Schedule fields that pass the JSON schema but don't make sense together. */
export class InvalidScheduleError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(message: string) {
        super();
        this.message = message;
    }
}

/** An expansion that isn't strictly a growth. */
export class CanvasShrinkError extends ApiError {
    public statusCode = 400;
    public message = "The canvas can only grow";
}

/** A canvas too large for a resize keyframe to fit in one recording chunk. */
export class CanvasTooLargeError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(maxArea: number) {
        super();
        this.message = `The canvas may not exceed ${maxArea} pixels in total`;
    }
}
