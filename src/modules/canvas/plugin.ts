import fp from "fastify-plugin";
import { config } from "@core/config";
import { metrics } from "@utils";
// Leaf import, not the barrel: the game module's routes import this one.
import { GameStatus } from "@modules/game";
import { CanvasService } from "./service";
import { RecordingService } from "./record";
import { PlacementPublisher } from "./publisher";
import { placementCooldown } from "./cooldown";
import { disposeTimingSweeper } from "./operations/timing";

declare module "fastify" {
    interface FastifyInstance {
        canvas: CanvasService;
        publisher: PlacementPublisher;
    }
}

export const canvas = fp(
    async function canvas(app) {
        /* The corner travels with the size, and has to.
         *
         * `recover()` below replays a `Resize` and sets the real one - but it
         * returns "rejected" for an unknown format version, a corrupt window or
         * a missing opening resize, and "there is no file" for a lost one. In
         * every one of those cases nothing replays, the canvas keeps whatever
         * corner it was built with, `roll()` writes an opening `Resize` naming
         * it, and `attach()` reconciles the game row *to the canvas* - so a
         * default of (0, 0) does not stay an in-memory mistake, it is persisted
         * over the season's real corner and compounds on every restart after
         * that. The database's last-known corner is the only other record of it.
         */
        const service = await CanvasService.create(
            app.game.width,
            app.game.height,
            { x: app.game.minX ?? 0, y: app.game.minY ?? 0 },
        );

        service.logger = app.log;

        service.recording = await RecordingService.create(service, app.log, {
            gameId: app.game.id,
            name: app.game.name,
            cooldown: app.game.cooldown,
            startedAt: app.game.startedAt ?? app.game.startsAt,
            endsAt: app.game.endsAt,
            recording: app.game.recording,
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
            /* Module-level singletons with sweeps of their own, armed at import
             * time. Unref'd now, so neither can hold the process open, but this
             * plugin is the closest thing either has to an owner and a shutdown
             * that leaves timers running is how `app.close()` came to be a
             * promise that resolved into a process that would not exit. */
            disposeTimingSweeper();
            placementCooldown.dispose();

            /* The game scheduler first. Its own plugin closes after this one,
             * so left alone a tick could end a season once the recording below
             * had been closed - and `finalize()` without a file handle seals
             * nothing. Awaited: it lets a tick already in flight finish its
             * database writes while the pool is still open. See
             * `GameService.destroy`. */
            await app.games.destroy();

            /* Before the final sync below, so no interval tick can run a
             * second one against the recording once it has been closed. */
            service.destroy();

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
        metrics.canvas.pending.bind(() => publisher.size);
        metrics.canvas.painted.bind(() => service.pixels.size);
        metrics.canvas.width.bind(() => service.width);
        metrics.canvas.height.bind(() => service.height);
        metrics.game.running.bind(() =>
            app.game.status === GameStatus.Running ? 1 : 0,
        );

        app.decorate("canvas", service);
        app.decorate("publisher", publisher);
    },
    {
        name: "canvas",
        dependencies: ["repository", "game"],
    },
);
