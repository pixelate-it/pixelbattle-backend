import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import {
    ApiError,
    NotFoundError,
    ValidationError,
    type ApiErrorResponse,
} from "@core/errors/api";
import { config } from "@core/config";

export const errorHandler = fp(
    async function errorHandler(app: FastifyInstance) {
        app.setNotFoundHandler((request) => {
            return new NotFoundError(request);
        });

        app.setSchemaErrorFormatter((errors, data) => {
            return new ValidationError([errors, data]);
        });

        app.setErrorHandler<ApiError>(async (error, _request, response) => {
            const isDev = config.isDev;
            if (isDev) console.error(error);

            const statusCode = error.statusCode ?? 500;

            const payload: ApiErrorResponse = {
                statusCode,
                code: error.constructor.name.slice(0, -"Error".length),
                message: error.message ?? "Internal Server Error",
                details: error.data,
            };

            if (statusCode === 500 && !isDev) {
                payload.code = "InternalServer";
                payload.message = "Internal Server Error";
                // `details` is masked along with `code`/`message`: no
                // ApiError today sets both statusCode 500 and `.data`, but
                // leaving it through would silently un-mask the next one
                // that does.
                payload.details = undefined;
            }

            response.status(statusCode).send(payload);
        });
    },
    { name: "errorhandler", dependencies: [] },
);
