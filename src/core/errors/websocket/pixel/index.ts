import { ErrorCode } from "@proto";
import { WebSocketError } from "../base.error";

export class PixelOutOfBoundsError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_PIXEL_OUT_OF_BOUNDS;
    public critical = false;

    constructor(max: number) {
        super();
        this.data = { max };
    }
}

/**
 * The season restricts which colors may be placed and this was not one.
 *
 * Carries the allowed set rather than just saying no: the client picked this
 * color from a palette it believes in, so the useful answer is the palette it
 * should be showing instead.
 */
export class ColorNotAllowedError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_PIXEL_COLOR_NOT_ALLOWED;
    public critical = false;

    constructor(colors: readonly number[]) {
        super();
        this.data = { colors: [...colors] };
    }
}
