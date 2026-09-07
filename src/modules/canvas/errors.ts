import { ApiError } from "@core/errors";

export class FillOutOfBoundsError extends ApiError {
    public statusCode = 400;
    public message = "Fill region is out of canvas bounds";
}

export class RollbackUnavailableError extends ApiError {
    public statusCode = 409;
    public message = "This season has no recording to roll back from";
}

export class RollbackRecordingChangedError extends ApiError {
    public statusCode = 409;
    public message =
        "The season ended and a new one started while this rollback was running - retry it";
}

export class ReplaySessionInvalidatedError extends ApiError {
    public statusCode = 409;
    public message =
        "This recording was rewritten by a rollback while rendering - retry it";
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
