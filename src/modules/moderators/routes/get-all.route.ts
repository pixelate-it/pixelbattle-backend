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

        // `id` reaches the wire as-is - no `_id` -> `id` rewrite needed, this
        // row already is the shape the frontend wants (core/app/hooks.ts).
        return response
            .code(200)
            .send(
                moderators.map(({ id, username, role }) => ({
                    id,
                    username,
                    role,
                })),
            );
    },
};
