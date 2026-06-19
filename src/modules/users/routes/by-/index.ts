import type { FastifyInstance } from "fastify";
import { bindUser } from "@core/hooks";
import { getById } from "./id.route";
import { getByUsername } from "./username.route";
//import { getByTag } from "./tag.route";

export async function byRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);

        app.route(getById);
        app.route(getByUsername);
    });

    //app.route(getByTag);
}
