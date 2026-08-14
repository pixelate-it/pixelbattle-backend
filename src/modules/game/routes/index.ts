import type { FastifyInstance } from "fastify";
import { authRequired, bindUser, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { get } from "./get.route";
import { schedule } from "./schedule.route";
import { post } from "./post.route";
import { patch } from "./patch.route";
import { remove } from "./delete.route";
import { expand } from "./expand.route";
import { modes } from "./modes.route";
import { disableMode } from "./disable-mode.route";
import { enableMode } from "./enable-mode.route";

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

        /* Admin, unlike stopping: switching a mode on changes the rules
         * under everybody playing, which is a decision about the season
         * rather than a response to an incident. */
        app.route(enableMode);
    });

    /* Moderator, not Admin: stopping a mode is what somebody reaches for while
     * a canvas is being eaten, and the people watching the canvas are
     * moderators. */
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, { minRole: UserRole.Moderator });

        app.route(disableMode);
    });

    app.route(get);
    /* Public: the manifests describe how a season plays, which is exactly
     * what a player needs to read. */
    app.route(modes);
}

export * from "./serialize";
