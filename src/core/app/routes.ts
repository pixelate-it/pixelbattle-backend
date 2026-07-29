import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

import { rootRoutes } from "@modules/root";
import { canvasRoutes } from "@modules/canvas";
import { gameRoutes } from "@modules/game";
import { authRoutes } from "@modules/auth";
import { banRoutes } from "@modules/bans";
import { moderatorsRoutes } from "@modules/moderators";
import { tagRoutes } from "@modules/tags";
import { statsRoutes } from "@modules/stats";
import { userRoutes } from "@modules/users";

export const routes = fp(
    async function routes(app: FastifyInstance) {
        await app.register(rootRoutes);
        await app.register(canvasRoutes, { prefix: "/pixels" });
        await app.register(gameRoutes, { prefix: "/game" });
        await app.register(authRoutes, { prefix: "/auth" });
        await app.register(banRoutes, { prefix: "/bans" });
        await app.register(moderatorsRoutes, { prefix: "/moderators" });
        await app.register(tagRoutes, { prefix: "/tags" });
        await app.register(statsRoutes, { prefix: "/stats" });
        await app.register(userRoutes, { prefix: "/users" });
    },
    {
        name: "routes",
        dependencies: [
            "plugins",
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
