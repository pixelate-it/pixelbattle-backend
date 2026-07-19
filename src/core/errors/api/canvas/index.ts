import { ApiError } from "../base.error";

export class FillOutOfBoundsError extends ApiError {
    public statusCode = 400;
    public message = "Fill region is out of canvas bounds";
}

export class FillTooLargeError extends ApiError {
    public statusCode = 400;
    public message = "Fill region exceeds maximum allowed area";

    constructor(max: number) {
        super();
        this.data = { max };
    }
}
