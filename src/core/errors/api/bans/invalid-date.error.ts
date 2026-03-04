import { ApiError } from "@core/errors/api/base.error";

export class InvalidDateError extends ApiError {
    public statusCode = 400;
    public message = "Expiration date is less than current date";

    constructor(until: number) {
        super();
        this.data = { until };
    }
}
