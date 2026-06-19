import type { FastifyInstance } from "fastify";
import { root } from "./root.route";
import { favicon } from "./favicon.route";

export async function rootRoutes(app: FastifyInstance) {
    app.route(favicon);
    app.route(root);
}
