import fp from "fastify-plugin";
import { StatsService } from "./service";

declare module "fastify" {
    interface FastifyInstance {
        stats: StatsService;
    }
}

export const stats = fp(
    async function stats(app) {
        /* Depends on canvas as well as the repository: the live standings read
         * `app.canvas.pixels`, and seeding the placement counts needs the
         * running game's recording to exist. */
        const service = await StatsService.create(app);

        /* The heat map counts flush windows rather than placements, so that
         * the live figure and a later replay of the same recording agree - see
         * LiveStats.recordWindow. Assigned here rather than imported by the
         * canvas, which knows nothing about stats. */
        app.canvas.onFlush = (ids) => service.live.recordWindow(ids);

        /* Read through `live` on every call rather than captured: a season
         * start swaps the ledger out, and a failed one swaps it back. */
        app.canvas.onWrite = (key, prev, next, placed) =>
            service.live.noteWrite(key, prev, next, placed);

        app.addHook("onClose", async () => {
            app.canvas.onFlush = undefined;
            app.canvas.onWrite = undefined;
            service.destroy();
        });

        app.decorate("stats", service);
    },
    { name: "stats", dependencies: ["repository", "game", "canvas"] },
);
