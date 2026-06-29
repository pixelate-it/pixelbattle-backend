import { ApiError } from "../base.error";

export class AvatarSizeError extends ApiError {
    public statusCode = 400;
    public message = "Avatar region too small";
}
