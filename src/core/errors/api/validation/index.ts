import type { SchemaErrorFormatter } from "fastify/types/schema";
import { ApiError } from "../base.error";

export class AvatarRegionError extends ApiError {
    public statusCode = 400;
    public message = "Invalid selected region";
}

export class AvatarShapeError extends ApiError {
    public statusCode = 400;
    public message = "Avatar region must be square";
}

export class AvatarSizeError extends ApiError {
    public statusCode = 400;
    public message = "Avatar region too small";
}

export class AvatarTooLargeError extends ApiError {
    public statusCode = 400;
    public message = "Avatar region too large";

    constructor(max: number) {
        super();
        this.data = { max };
    }
}

/** A value the database could not hold - see `isOutOfRangeError`. */
export class ValueOutOfRangeError extends ApiError {
    public statusCode = 400;
    public message = "Value out of range";
}

export class ValidationError extends ApiError {
    public statusCode = 400;
    public message = "Validation error";

    constructor(schema: Parameters<SchemaErrorFormatter>) {
        super();

        this.data = {
            errors: schema[0],
            dataVar: schema[1],
        };
    }
}
