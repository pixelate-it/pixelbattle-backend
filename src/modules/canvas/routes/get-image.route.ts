import type { RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";

export const getAll: RouteOptions = {
    method: "GET",
    url: ".png",
    config: { rateLimit: limit("cached") },
    async handler(request, response) {
        const canvas = request.server.canvas.cachedImage;
        if (!canvas) return response.code(503).send();

        return response
            .header("Content-Type", "image/png")
            .header("Cache-Control", "public, max-age=1")
            .code(200)
            .send(canvas);
    },
};
