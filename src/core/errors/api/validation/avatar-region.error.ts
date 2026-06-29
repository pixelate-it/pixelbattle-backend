import { ApiError } from "../base.error";

export class AvatarRegionError extends ApiError {
    public statusCode = 400;
    public message = "Invalid selected region";
}
