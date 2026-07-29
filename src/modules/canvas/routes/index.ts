import type { FastifyInstance } from "fastify";
import { bindUser, authRequired, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { getAll } from "./get-image.route";
import { getOne } from "./get-one.route";
import { fill } from "./fill.route";
import { getTags } from "./get-tags.route";
import { getHistory } from "./get-history.route";
import { rollback } from "./rollback.route";

export async function canvasRoutes(app: FastifyInstance) {
    app.route(getAll);
    app.route(getOne);
    app.route(getTags);
    app.route(getHistory);

    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, {
            minRole: UserRole.Moderator,
        });

        app.route(fill);
        app.route(rollback);
    });
}
