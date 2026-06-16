import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import type { MongoGame } from "@modules/game";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        game: MongoGame;
    }
}

export const game = fp(
    async function game(app: FastifyInstance) {
        const _id = BigInt("433866403552854016");

        const game = await app.repository.games.collection.findOneAndUpdate(
            { _id },
            { $setOnInsert: { _id, ...config.game } },
            { upsert: true, returnDocument: "after" }
        );

        if (!game) {
            throw new Error(
                "Failed to initialize or find the game configuration in database"
            );
        }

        app.decorate("game", game);
    },
    { name: "game", dependencies: ["database", "repository"] }
);
