import type { FastifyInstance } from "fastify";
import { authRequired, bindUser, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { get } from "./get.route";
import { patch } from "./patch.route";

export async function gameRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, { minRole: UserRole.Admin });

        app.route(patch);
    });
    app.route(get);
}
