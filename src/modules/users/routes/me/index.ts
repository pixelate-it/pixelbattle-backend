import type { FastifyInstance } from "fastify";
import { bindUser, authRequired } from "@core/hooks";
import { getMe } from "./me.route";

export async function meRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);

        app.route(getMe);
        //app.route(change);
    });
}
