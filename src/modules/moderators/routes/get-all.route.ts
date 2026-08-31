import type { RouteOptions } from "fastify";

export const getAll: RouteOptions = {
    method: "GET",
    url: "/",
    config: {
        rateLimit: {
            max: 2,
            timeWindow: 3000,
        },
    },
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
