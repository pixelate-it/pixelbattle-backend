import type { RouteOptions } from "fastify";

export const getAll: RouteOptions = {
    method: "GET",
    url: ".png",
    config: {
        rateLimit: {
            max: 3,
            timeWindow: 3000,
        },
    },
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
