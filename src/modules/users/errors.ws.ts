import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";

export class UserNotFoundError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_NOT_FOUND;
}

/**
 * This player is banned and may not place.
 *
 * Carries no code of its own because the protocol has none yet: the client
 * gets `ERROR_CODE_UNSPECIFIED` and falls back to its own message. That is not
 * a step down from what this used to be - a bare `Error`, which reached the
 * client as exactly the same unspecified envelope - and a dedicated code
 * belongs in the protocol repo, next to the client string that would give it a
 * point.
 *
 * Worth being a class regardless of what it puts on the wire, because the
 * generic catch in `lifecycle.ts` logs anything that is *not* a
 * `WebSocketError` at error level as `ws.operation_failed`. A banned player
 * clicking the canvas is a rule doing its job, not a bug in a handler, and it
 * has no business in the log an operator reads to find real ones.
 */
export class UserBannedError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_UNSPECIFIED;
}

export class UserCooldownError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_USER_COOLDOWN;

    constructor(until: number) {
        super();
        this.data = { until };
    }
}
