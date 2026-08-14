import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";

export class GameNotRunningError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_GAME_NOT_RUNNING;
    public critical = false;
}
