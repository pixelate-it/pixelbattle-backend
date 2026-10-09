import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";

export class UserNotFoundError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_NOT_FOUND;
}

/**
 * This player is banned and may not place.
 *
 * Its own code: it used to go out as `ERROR_CODE_UNSPECIFIED`, which the
 * client reads as "couldn't place the pixel, try again" - and cancels the
 * cooldown for, since it is not a cooldown refusal - so a player banned while
 * their socket was down was invited to keep clicking and never told why.
 *
 * A class rather than a bare `Error` either way, because the generic catch in
 * `lifecycle.ts` logs anything that is *not* a `WebSocketError` at error level
 * as `ws.operation_failed`. A banned player clicking the canvas is a rule
 * doing its job, not a bug in a handler.
 */
export class UserBannedError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_BANNED;
}

export class UserCooldownError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_COOLDOWN;

    constructor(until: number) {
        super();
        this.data = { until };
    }
}
