import type { RouteOptions } from "fastify";
import { serializeGame } from "./serialize";

export const schedule: RouteOptions = {
    method: "GET",
    url: "/schedule",
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const upcoming = await request.server.repository.games.findUpcoming();

        return response.code(200).send(upcoming.map(serializeGame));
    },
};
