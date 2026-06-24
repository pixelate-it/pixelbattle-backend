import { ErrorCode } from "@proto";
import { WebSocketError } from "../base.error";

export class UserNotFoundError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_NOT_FOUND;
    public critical = false;
}
