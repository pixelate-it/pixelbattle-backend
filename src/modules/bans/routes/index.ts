import type { FastifyInstance } from "fastify";
import { bindUser, authRequired, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { postBan } from "./post-ban.route";
import { deleteBan } from "./delete-ban.route";

export async function banRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, {
            minRole: UserRole.Moderator
        });

        app.route(postBan);
        app.route(deleteBan);
    });
}
