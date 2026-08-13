import { ApiError } from "@core/errors";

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
