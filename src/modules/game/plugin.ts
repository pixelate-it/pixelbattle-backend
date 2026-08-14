import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { GameService } from "./service";
import type { MongoGame } from "./entity";

declare module "fastify" {
    interface FastifyInstance {
        /** Owns the schedule and the lifecycle transitions. */
        games: GameService;
        /** The game whose canvas is in memory. Never null - see resolveCurrent. */
        game: MongoGame;
    }
}

export const game = fp(
    async function game(app: FastifyInstance) {
        const service = await GameService.create(app);

        app.addHook("onClose", () => service.destroy());

        app.decorate("games", service);

        /* Reads all over the app want the current game, not the service, so it
         * stays a decorator - but backed by the service instead of a snapshot
         * that only the PATCH route knew how to keep up to date.
         *
         * The scheduler is armed later, from the canvas plugin: starting a
         * game needs a canvas to reset and a recording to roll. */
        app.decorate("game", {
            getter: () => service.current,
        });
    },
    { name: "game", dependencies: ["repository"] },
);
