import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import {
    apiErrorCode,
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

        app.setErrorHandler<ApiError>(async (error, request, response) => {
            const isDev = config.isDev;
            if (isDev) console.error(error);

            const statusCode = error.statusCode ?? 500;

            /* A custom handler replaces Fastify's own, and with it the only
             * thing that logged a failure - so a 500 in production was a bare
             * "request completed" line, with no error and no stack, and the
             * client is told nothing on purpose. */
            if (statusCode >= 500)
                request.log.error({ err: error }, "http.request_failed");

            const payload: ApiErrorResponse = {
                statusCode,
                code: apiErrorCode(error),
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
