import { ErrorCode } from "@proto";
import { WebSocketError } from "../base.error";

export class GameNotRunningError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_GAME_NOT_RUNNING;
    public critical = false;
}
