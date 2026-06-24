import type { FastifyInstance } from "fastify";
import { byRoutes } from "./by-";
import { meRoutes } from "./me";
import { search } from "./search.route";

export async function userRoutes(app: FastifyInstance) {
    await app.register(byRoutes, { prefix: "/by-" });
    await app.register(meRoutes, { prefix: "/me" });

    app.route(search);
}
