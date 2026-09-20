import type { RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";

export const favicon: RouteOptions = {
    method: "GET",
    url: "/favicon.ico",
    config: { rateLimit: limit("cached") },
    handler: (request, response) => {
        const icon = Bun.file(
            import.meta.dirname + "/../../../../assets/favicon.ico",
        );

        return response
            .header("Content-Type", "image/x-icon")
            .code(200)
            .send(icon.stream());
    },
};
