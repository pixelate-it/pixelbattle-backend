import { ApiError } from "@core/errors/api/base.error";

export class AlreadyBannedError extends ApiError {
    public statusCode = 400;
    public message = "User is already banned";

    constructor(id: string, until: number) {
        super();
        this.data = { id, until };
    }
}
