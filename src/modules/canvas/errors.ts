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

/**
 * A defect (a truncated tail, a bad length prefix, an undecodable chunk)
 * stopped a rollback's read of the recording short of where it should have
 * ended. Neither `planRollback`'s replay nor `compact`'s rewrite can tell a
 * genuine defect apart from "the file simply ends here" on their own -
 * that ambiguity is fine for a normal boot replay, which treats it as
 * ordinary end-of-file, but a rollback silently trusting a truncated read
 * would revert less than it claims to, or a compaction would silently
 * discard everything past the defect from the season's own archive. Thrown
 * rather than logged, so the caller gets a 409 instead of a quiet undercount.
 */
export class RollbackRecordingDefectError extends ApiError {
    public statusCode = 409;
    public message =
        "The recording could not be fully read while rolling back - it may be corrupt or truncated";

    constructor(defect: string, detail: Record<string, unknown>) {
        super();
        this.data = { defect, detail };
    }
}

/**
 * The recording a replay is reading names something its writer could never
 * have produced - a bit flip in a `Resize` - so the frame cannot be drawn.
 * The replay's counterpart to `RollbackRecordingDefectError`, refused the same
 * way rather than as a bare 500.
 */
export class ReplayRecordingDefectError extends ApiError {
    public statusCode = 409;
    public message =
        "The recording could not be read at this moment - it may be corrupt";

    constructor(defect: string, detail: Record<string, unknown>) {
        super();
        this.data = { defect, detail };
    }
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
