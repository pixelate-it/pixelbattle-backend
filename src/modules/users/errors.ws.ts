import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";

export class UserNotFoundError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_NOT_FOUND;
}

export class UserCooldownError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_COOLDOWN;

    constructor(until: number) {
        super();
        this.data = { until };
    }
}
