import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { limit } from "@core/rate-limit";

export const search: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { q: string } }
> = {
    method: "GET",
    url: "/search",
    schema: {
        querystring: {
            type: "object",
            required: ["q"],
            properties: {
                q: {
                    type: "string",
                    minLength: 2,
                    maxLength: 20,
                    pattern: "^[a-zA-Z0-9_.-]+$",
                },
            },
        },
    },
    config: { rateLimit: limit("heavy") },
    async handler(request, response) {
        const users = await request.server.repository.users.search(
            request.query.q,
        );

        return response.code(200).send(users);
    },
};
