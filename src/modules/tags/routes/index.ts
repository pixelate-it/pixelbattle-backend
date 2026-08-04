import type { FastifyInstance } from "fastify";
import { authRequired, bindUser } from "@core/hooks";
import { byRoutes } from "./by-";
import { getAll } from "./get-all.route";
import { getOne } from "./get-one.route";
import { members } from "./members.route";
import { post } from "./post.route";
import { patch } from "./patch.route";
import { remove } from "./delete.route";
import { joinTag } from "./join.route";
import { leaveTag } from "./leave.route";
import { kick } from "./kick.route";
import { transferTag } from "./transfer.route";
import { requests } from "./requests.route";
import { acceptTagRequest, rejectTagRequest } from "./resolve-request.route";
import { cancelTagRequest } from "./cancel-request.route";

export async function tagRoutes(app: FastifyInstance) {
    /* Public reads still take bindUser: GET /:id tailors its response to the
     * caller - the owner gets their pending-request count - without requiring
     * anyone to be signed in. */
    await app.register(async (app) => {
        await app.register(bindUser);

        app.route(getAll);
        app.route(getOne);
        app.route(members);
    });

    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);

        app.route(post);
        app.route(patch);
        app.route(remove);
        app.route(joinTag);
        app.route(cancelTagRequest);
        app.route(leaveTag);
        app.route(kick);
        app.route(transferTag);
        app.route(requests);
        app.route(acceptTagRequest);
        app.route(rejectTagRequest);
    });

    /* Kept under its own prefix so /tags/:id cannot swallow /tags/by-name/foo
     * - Fastify would otherwise have to disambiguate a param against a static
     * segment at the same depth. */
    await app.register(byRoutes, { prefix: "/by-" });
}

export * from "./serialize";
