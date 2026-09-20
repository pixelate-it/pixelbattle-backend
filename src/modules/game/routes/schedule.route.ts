import type { RouteOptions } from "fastify";
import { serializeGame } from "./serialize";
import { limit } from "@core/rate-limit";

export const schedule: RouteOptions = {
    method: "GET",
    url: "/schedule",
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const upcoming = await request.server.repository.games.findUpcoming();

        return response.code(200).send(upcoming.map(serializeGame));
    },
};
