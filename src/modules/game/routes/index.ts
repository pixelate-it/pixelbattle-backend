import type { FastifyInstance } from "fastify";
import { get } from "./get.route";

export function gameRoutes(app: FastifyInstance) {
    app.route(get);
}
