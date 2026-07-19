import { ApiError } from "../base.error";

export class AlreadyBannedError extends ApiError {
    public statusCode = 400;
    public message = "User is already banned";

    constructor(id: string, until: number) {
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

export class NotAllowedError extends ApiError {
    public statusCode = 403;
    public message = "You are not allowed to ban this user";

    constructor(id: string) {
        super();
        this.data = { id };
    }
}
