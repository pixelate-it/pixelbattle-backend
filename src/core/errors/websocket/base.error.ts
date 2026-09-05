import type { ErrorCode } from "@proto";

export abstract class WebSocketError extends Error {
    public abstract readonly statusCode: ErrorCode;
    public data?: Record<string, unknown>;
}
