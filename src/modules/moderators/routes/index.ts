import type { FastifyInstance } from "fastify";
import { getAll } from "./get-all.route";

export async function moderatorsRoutes(app: FastifyInstance) {
    app.route(getAll);
}
