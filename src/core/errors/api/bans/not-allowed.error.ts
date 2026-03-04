import { ApiError } from "@core/errors/api/base.error";

export class NotAllowedError extends ApiError {
    public statusCode = 403;
    public message = "You are not allowed to ban this user";

    constructor(id: string) {
        super();
        this.data = { id };
    }
}
