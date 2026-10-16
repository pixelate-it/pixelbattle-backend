export abstract class ApiError extends Error {
    public abstract readonly statusCode: number;
    public abstract readonly message: string;
    public data?: Record<string, unknown>;

    constructor() {
        super();

        Object.setPrototypeOf(this, new.target.prototype);

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, this.constructor);
        }
    }
}

/**
 * The `code` an error goes out under: its class name without the `Error`
 * suffix. One spelling, because the frontend maps it to words wherever it
 * arrives - in an error body, or as an OAuth callback's `login_error`.
 */
export const apiErrorCode = (error: Error) =>
    error.constructor.name.replace(/Error$/, "");
