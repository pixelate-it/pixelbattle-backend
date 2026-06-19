import type { FastifyInstance } from "fastify";
import { byRoutes } from "./by-";
import { meRoutes } from "./me";

export async function userRoutes(app: FastifyInstance) {
    await app.register(byRoutes, { prefix: "/by-" });
    await app.register(meRoutes, { prefix: "/me" });
}
