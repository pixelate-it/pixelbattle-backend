import fp from "fastify-plugin";
import { CanvasService } from "@modules/canvas";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        canvas: CanvasService;
    }
}

export const canvas = fp(
    async function canvas(app) {
        const service = new CanvasService(
            app.repository.canvas,
            app.game.width,
            app.game.height
        );

        await service.init();
        if (!app.game.ended)
            service.syncInterval = setInterval(
                () => service.sync(),
                config.syncTime
            );

        app.decorate("canvas", service);
    },
    {
        name: "canvas",
        dependencies: ["database", "repository", "game"]
    }
);
