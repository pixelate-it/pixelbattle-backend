import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";

export interface CanvasWindow {
    width: number;
    height: number;
    minX: number;
    minY: number;
}

export class PixelOutOfBoundsError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_PIXEL_OUT_OF_BOUNDS;
    public critical = false;

    constructor(window: CanvasWindow) {
        super();
        this.data = { bounds: window };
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
