import { ApiError } from "../base.error";

export class EntityInvalidError extends ApiError {
    public statusCode = 400;
    public message = "Entity is invalid";

    constructor(entity: string) {
        super();
        this.data = { entity };
    }
}

export class EntityNotFoundError extends ApiError {
    public statusCode = 404;
    public message = "Entity is not found";

    constructor(entity: string) {
        super();
        this.data = { entity };
    }
}
