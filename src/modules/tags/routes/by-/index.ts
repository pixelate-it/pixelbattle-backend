import type { FastifyInstance } from "fastify";
import { bindUser } from "@core/hooks";
import { getById } from "./id.route";
import { getByName } from "./name.route";

export async function byRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);

        app.route(getById);
        app.route(getByName);
    });
}
