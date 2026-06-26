import fp from "fastify-plugin";
import { CanvasService } from "@modules/canvas";

declare module "fastify" {
    interface FastifyInstance {
        canvas: CanvasService;
    }
}

export const canvas = fp(
    async function canvas(app) {
        const service = await CanvasService.create(
            app.repository.canvas,
            app.game.width,
            app.game.height
        );

        app.addHook("onClose", async () => await service.sync());

        app.decorate("canvas", service);
    },
    {
        name: "canvas",
        dependencies: ["repository", "game"]
    }
);
