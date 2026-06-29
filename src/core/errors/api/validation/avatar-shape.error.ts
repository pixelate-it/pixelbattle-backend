import { ApiError } from "../base.error";

export class AvatarShapeError extends ApiError {
    public statusCode = 400;
    public message = "Avatar region must be square";
}
