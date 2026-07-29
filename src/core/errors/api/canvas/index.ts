import { ApiError } from "../base.error";

export class FillOutOfBoundsError extends ApiError {
    public statusCode = 400;
    public message = "Fill region is out of canvas bounds";
}

export class RollbackUnavailableError extends ApiError {
    public statusCode = 409;
    public message = "This season has no recording to roll back from";
}

export class RollbackAcrossExpansionError extends ApiError {
    public statusCode = 409;
    public message =
        "The canvas was expanded inside this window, which re-addressed every pixel";

    constructor(expandedAt: number) {
        super();
        this.data = { expandedAt };
    }
}

export class RollbackTooLargeError extends ApiError {
    public statusCode = 400;
    public message = "Rollback would touch more pixels than allowed at once";

    constructor(matched: number, max: number) {
        super();
        this.data = { matched, max };
    }
}

export class RollbackBanDurationError extends ApiError {
    public statusCode = 400;
    public message = "A ban issued with a rollback must have an end date";
}

export class FillTooLargeError extends ApiError {
    public statusCode = 400;
    public message = "Fill region exceeds maximum allowed area";

    constructor(max: number) {
        super();
        this.data = { max };
    }
}
