import type { RouteOptions } from "fastify";
import { type MongoUser, UserRole } from "@modules/users";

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
        const moderators = await request.server.repository.users.collection
            .find({
                role: {
                    $gte: UserRole.Academy,
                },
            })
            .project<Pick<MongoUser, "_id" | "username" | "role">>({
                _id: 1,
                username: 1,
                role: 1,
            })
            .toArray();

        return response.code(200).send(moderators);
    },
};
