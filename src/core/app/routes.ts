import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

/* By leaf, and this is the one file allowed to: a module's routes are wiring,
 * not part of what it offers other modules. Exporting them from the barrels is
 * what used to pull the entire HTTP layer in behind a type import. */
import { rootRoutes } from "@modules/root/routes";
import { canvasRoutes } from "@modules/canvas/routes";
import { gameRoutes } from "@modules/game/routes";
import { authRoutes } from "@modules/auth/routes";
import { banRoutes } from "@modules/bans/routes";
import { moderatorsRoutes } from "@modules/moderators/routes";
import { tagRoutes } from "@modules/tags/routes";
import { statsRoutes } from "@modules/stats/routes";
import { territoryRoutes } from "@modules/territories/routes";
import { userRoutes } from "@modules/users/routes";

export const routes = fp(
    async function routes(app: FastifyInstance) {
        await app.register(rootRoutes);
        await app.register(canvasRoutes, { prefix: "/pixels" });
        await app.register(gameRoutes, { prefix: "/game" });
        await app.register(authRoutes, { prefix: "/auth" });
        await app.register(banRoutes, { prefix: "/bans" });
        await app.register(moderatorsRoutes, { prefix: "/mods" });
        await app.register(tagRoutes, { prefix: "/tags" });
        await app.register(statsRoutes, { prefix: "/stats" });
        await app.register(territoryRoutes, { prefix: "/territories" });
        await app.register(userRoutes, { prefix: "/users" });
    },
    {
        name: "routes",
        dependencies: [
            "plugins",
            "ratelimit",
            "repository",
            "canvas",
            "game",
            "errorhandler",
            "oauth2",
            "websocket",
            "hooks",
        ],
    },
);
