import type { RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";

export const getAll: RouteOptions = {
    method: "GET",
    url: "/",
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const moderators =
            await request.server.repository.users.findModerators();

        return response.code(200).send(
            moderators.map(({ id, username, role }) => ({
                id,
                username,
                role,
            })),
        );
    },
};
