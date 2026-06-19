import type { FastifyInstance } from "fastify";
import { byRoutes } from "./by-";

export async function tagRoutes(app: FastifyInstance) {
    await app.register(byRoutes, { prefix: "/by-" });
}
