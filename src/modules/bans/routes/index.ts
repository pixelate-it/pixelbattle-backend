import type { FastifyInstance } from "fastify";
import { bindUser, authRequired, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { postBan } from "./post-ban.route";
import { deleteBan } from "./delete-ban.route";

export function banRoutes(app: FastifyInstance, _: unknown, done: () => void) {
    app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, {
            minRole: UserRole.Moderator
        });

        app.route(postBan);
        app.route(deleteBan);
    });

    done();
}
