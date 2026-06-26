import fp from "fastify-plugin";
import { CanvasService, RecordingService } from "@modules/canvas";

declare module "fastify" {
    interface FastifyInstance {
        canvas: CanvasService;
    }
}

export const canvas = fp(
    async function canvas(app) {
        const service = await CanvasService.create(
            app.game.width,
            app.game.height
        );

        service.recording = await RecordingService.create(service);

        app.addHook("onClose", async () => {
            await service.sync();
            await service.recording?.close();
        });

        app.decorate("canvas", service);
    },
    {
        name: "canvas",
        dependencies: ["repository", "game"]
    }
);
