import fp from "fastify-plugin";
import { config } from "@core/config";
import { CanvasService } from "./service";
import { RecordingService } from "./record";
import { PlacementPublisher } from "./publisher";

declare module "fastify" {
    interface FastifyInstance {
        canvas: CanvasService;
        publisher: PlacementPublisher;
    }
}

export const canvas = fp(
    async function canvas(app) {
        const service = await CanvasService.create(
            app.game.width,
            app.game.height,
        );

        service.logger = app.log;

        service.recording = await RecordingService.create(service, app.log, {
            gameId: app.game._id,
            name: app.game.name,
            cooldown: app.game.cooldown,
            startedAt: app.game.startedAt ?? app.game.startsAt,
            endsAt: app.game.endsAt,
        });

        /* Arms the scheduler now that it has something to reset and roll.
         * recover() may have resized the canvas past what the database says,
         * so attach() reconciles the two before ticking. */
        await app.games.attach(service);

        const publisher = new PlacementPublisher(
            service,
            config.broadcastTickMs,
        );
        publisher.logger = app.log;

        app.addHook("onClose", async () => {
            /* Nothing to send to: the sockets are going away with us, and the
             * pixels themselves are already on the canvas for sync() to
             * record. This is only here so a queued flush cannot fire into a
             * shutdown that is already underway. */
            publisher.clear();

            await Promise.race([
                (async () => {
                    await service.sync();
                    await service.recording?.close();
                })(),
                new Promise((_, reject) =>
                    setTimeout(
                        () => reject(new Error("onClose timeout")),
                        7500,
                    ),
                ),
            ]).catch((err) => app.log.error(err, "onClose failed"));
        });
        app.decorate("canvas", service);
        app.decorate("publisher", publisher);
    },
    {
        name: "canvas",
        dependencies: ["repository", "game"],
    },
);
