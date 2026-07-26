import { ApiError } from "../base.error";

export class NotEnoughPrivilegesError extends ApiError {
    public statusCode = 400;
    public message = "Not enough privileges";

    constructor(role: number) {
        super();
        this.data = { requiredRole: role };
    }
}

export class TokenBannedError extends ApiError {
    public statusCode = 400;
    public message = "You are banned from PixelBattle";
}

export class UsernameTakenError extends ApiError {
    public statusCode = 409;
    public message = "This username is already taken";
}

export class UserCooldownError extends ApiError {
    public statusCode = 400;
    public message = "Wait a few seconds";

    constructor(time: number) {
        super();
        this.data = { time };
    }
}
