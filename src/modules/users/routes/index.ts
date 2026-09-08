import type { FastifyInstance } from "fastify";
import { get } from "./get.route";
import { patch } from "./patch.route";
import { patchRole } from "./patch-role.route";
import { search } from "./search.route";
import { authRequired, bindUser } from "@core/hooks";

export async function userRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);

        app.route(get);
    });

    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);

        app.route(patch);
        app.route(patchRole);
    });

    app.route(search);
}
