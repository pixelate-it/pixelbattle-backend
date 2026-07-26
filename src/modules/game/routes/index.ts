import type { FastifyInstance } from "fastify";
import { authRequired, bindUser, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { get } from "./get.route";
import { schedule } from "./schedule.route";
import { post } from "./post.route";
import { patch } from "./patch.route";
import { remove } from "./delete.route";
import { expand } from "./expand.route";

export async function gameRoutes(app: FastifyInstance) {
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, { minRole: UserRole.Admin });

        app.route(post);
        app.route(patch);
        app.route(remove);
        app.route(expand);

        /* Admin-only: a season is announced by its Discord event, and this
         * lists the ones that have not been announced yet - names, sizes and
         * exact start times included. The panel is its only consumer. */
        app.route(schedule);
    });

    app.route(get);
}

export * from "./serialize";
