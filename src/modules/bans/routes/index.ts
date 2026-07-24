import type { FastifyInstance } from "fastify";
import { bindUser, authRequired, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { get } from "./get.route";
import { post } from "./post.route";
import { remove } from "./delete.route";

export async function banRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);

        app.route(get);
    });

    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, {
            minRole: UserRole.Moderator,
        });

        app.route(post);
        app.route(remove);
    });
}
