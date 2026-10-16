import { describe, expect, test } from "bun:test";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { ApiError, RateLimitError } from "@core/errors/api";
import { callbackErrorHandler } from "./base-callback";

class DatabaseDownError extends ApiError {
    public statusCode = 503;
    public message = "Database down";
}

/** Runs the handler against a stand-in, recording the redirect and the log. */
function handle(err: unknown) {
    const logged: unknown[] = [];
    let location: string | null = null;

    const request = {
        routeOptions: { url: "/auth/login/discord" },
        log: { error: (...args: unknown[]) => logged.push(args) },
    };
    const response = {
        redirect(target: string) {
            location = target;
            return response;
        },
    };

    callbackErrorHandler(
        err,
        request as unknown as FastifyRequest,
        response as unknown as FastifyReply,
    );

    return {
        code: new URL(location!).searchParams.get("login_error"),
        logged,
    };
}

describe("callbackErrorHandler", () => {
    /* A crowd behind one NAT meets the `auth` tier before the handler runs,
     * and the browser was left on the API's JSON. */
    test("sends a rate limit back to the frontend as a redirect", async () => {
        const app = Fastify();
        app.route({
            method: "GET",
            url: "/auth/login/discord",
            errorHandler: callbackErrorHandler,
            onRequest: async () => {
                throw new RateLimitError("1 minute");
            },
            handler: async () => "unreachable",
        });

        const response = await app.inject("/auth/login/discord");

        expect(response.statusCode).toBe(302);
        expect(
            new URL(response.headers.location!).searchParams.get("login_error"),
        ).toBe("RateLimit");
    });

    test("does not log a refusal", () => {
        const { code, logged } = handle(new RateLimitError("1 minute"));

        expect(code).toBe("RateLimit");
        expect(logged).toEqual([]);
    });

    /* It replaces the global handler, which is what logs a 5xx - an ApiError
     * one included. */
    test("logs a 5xx ApiError, not only an unknown error", () => {
        const { code, logged } = handle(new DatabaseDownError());

        expect(code).toBe("DatabaseDown");
        expect(logged).toHaveLength(1);
    });

    test("answers an unknown error as AuthLogin and logs it", () => {
        const { code, logged } = handle(new TypeError("boom"));

        expect(code).toBe("AuthLogin");
        expect(logged).toHaveLength(1);
    });
});
