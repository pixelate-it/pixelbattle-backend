import { ApiError } from "../base.error";

export class NotAuthorizedError extends ApiError {
    public statusCode = 401;
    public message = "You need to authorize first";
}
