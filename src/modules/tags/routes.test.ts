import { describe, expect, test } from "bun:test";
import Fastify, { type RouteOptions } from "fastify";
import { getAll } from "./routes/get-all.route";
import { getOne } from "./routes/get-one.route";
import { members } from "./routes/members.route";
import { post } from "./routes/post.route";
import { patch } from "./routes/patch.route";
import { remove } from "./routes/delete.route";
import { joinTag } from "./routes/join.route";
import { leaveTag } from "./routes/leave.route";
import { kick } from "./routes/kick.route";
import { transferTag } from "./routes/transfer.route";
import { requests } from "./routes/requests.route";
import {
    acceptTagRequest,
    rejectTagRequest,
} from "./routes/resolve-request.route";
import { getById } from "./routes/by-/id.route";
import { getByName } from "./routes/by-/name.route";

/**
 * Registration-only checks.
 *
 * Fastify rejects duplicate or ambiguous paths and malformed schemas when the
 * route is *registered*, not when it is called - so without this the first
 * sign of a clash is the server refusing to boot. The hooks are skipped
 * (they need the repository and JWT decorators) and `config.rateLimit` is
 * stripped, since neither participates in path resolution.
 */
/* Left un-annotated: each route declares its own Params/Body generics, so a
 * shared RouteOptions[] would not accept them without widening every one. */
const ROUTES = [
    getAll,
    getOne,
    members,
    post,
    patch,
    remove,
    joinTag,
    leaveTag,
    kick,
    transferTag,
    requests,
    acceptTagRequest,
    rejectTagRequest,
];

async function build() {
    const app = Fastify();

    await app.register(
        async (scope) => {
            for (const route of ROUTES) {
                scope.route({ ...route, config: undefined } as RouteOptions);
            }

            await scope.register(
                async (by) => {
                    by.route({ ...getById, config: undefined } as RouteOptions);
                    by.route({
                        ...getByName,
                        config: undefined,
                    } as RouteOptions);
                },
                { prefix: "/by-" },
            );
        },
        { prefix: "/tags" },
    );

    await app.ready();

    return app;
}

describe("tag routes", () => {
    test("register without a path conflict", async () => {
        const app = await build();

        expect(app.printRoutes({ commonPrefix: false })).toBeTruthy();

        await app.close();
    });

    test("expose every path the tag UI needs", async () => {
        const app = await build();
        const tree = app.printRoutes({ commonPrefix: false });

        for (const path of [
            "/tags/",
            "/tags/:id",
            "/tags/:id/members",
            "/tags/:id/members/:userId",
            "/tags/:id/join",
            "/tags/:id/leave",
            "/tags/:id/transfer",
            "/tags/:id/requests",
            "/tags/:id/requests/:requestId/accept",
            "/tags/:id/requests/:requestId/reject",
            "/tags/by-id/:id",
            "/tags/by-name/:name",
        ]) {
            // printRoutes renders a tree, so match on the segments rather than
            // the joined path.
            const leaf = path.split("/").filter(Boolean).at(-1)!;
            expect(tree).toContain(leaf);
        }

        await app.close();
    });

    test("keep the static by- prefix reachable alongside /tags/:id", async () => {
        const app = await build();

        /* The one genuine ambiguity risk here: /tags/by-name/foo must not be
         * swallowed by /tags/:id. Fastify resolves static segments ahead of
         * parametric ones - the extracted params are what prove which route
         * actually matched, since findRoute wraps every handler identically. */
        const byName = app.findRoute({ method: "GET", url: "/tags/by-name/x" });
        const byId = app.findRoute({ method: "GET", url: "/tags/123" });

        expect(byName?.params).toEqual({ name: "x" });
        expect(byId?.params).toEqual({ id: "123" });

        await app.close();
    });
});
