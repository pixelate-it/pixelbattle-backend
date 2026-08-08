import { ApiError } from "../base.error";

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

/** A mode id no build of the server knows. */
export class UnknownModeError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(id: string) {
        super();
        this.message = `Unknown game mode: ${id}`;
    }
}

/** The same mode listed twice for one season. */
export class DuplicateModeError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(id: string) {
        super();
        this.message = `Game mode listed more than once: ${id}`;
    }
}

/**
 * Two modes that cannot share a season.
 *
 * Refused here rather than at run time: the alternative is two modes moving
 * the same pixel to different places, which has no defined answer and would
 * surface as the canvas quietly disagreeing with itself.
 */
export class IncompatibleModesError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(trait: string, ids: readonly string[]) {
        super();
        this.message = `Only one game mode per season may be "${trait}": ${ids.join(", ")}`;
    }
}

/** Config that passed the route schema but not the mode's own. */
export class InvalidModeConfigError extends ApiError {
    public statusCode = 400;
    public message: string;

    constructor(id: string, details: string) {
        super();
        this.message = `Invalid config for game mode "${id}": ${details}`;
    }
}
