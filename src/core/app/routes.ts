import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { rootRoutes } from "@modules/root";
import { canvasRoutes } from "@modules/canvas";
import { gameRoutes } from "@modules/game";
import { authRoutes } from "@modules/auth";
import { banRoutes } from "@modules/bans";
import { moderatorsRoutes } from "@modules/moderators";
//import { tagRoutes } from "@modules/tags";
import { userRoutes } from "@modules/users";

export const routes = fp(
    async function routes(app: FastifyInstance) {
        app.register(rootRoutes);
        app.register(canvasRoutes, { prefix: "/pixels" });
        app.register(gameRoutes, { prefix: "/game" });
        app.register(authRoutes, { prefix: "/auth" });
        app.register(banRoutes, { prefix: "/bans" });
        app.register(moderatorsRoutes, { prefix: "/moderators" });
        //app.register(tagRoutes, { prefix: "/tags" });
        app.register(userRoutes, { prefix: "/users" });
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
            "hooks"
        ]
    }
);
