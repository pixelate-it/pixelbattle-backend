import { ApiError } from "../base.error";

export class AuthLoginError extends ApiError {
    public message = "Please return to the login page and try again";
    public statusCode = 400;
}

export class NotAuthorizedError extends ApiError {
    public statusCode = 401;
    public message = "You need to authorize first";
}

export class NotVerifiedEmailError extends ApiError {
    public message = "Please confirm your discord account email";
    public statusCode = 401;
}
