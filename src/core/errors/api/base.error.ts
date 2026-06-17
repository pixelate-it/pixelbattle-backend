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
