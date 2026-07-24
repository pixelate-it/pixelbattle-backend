import fp from "fastify-plugin";
import { MongoClient } from "mongodb";
import { GameRepository } from "@modules/game";
import { UserRepository } from "@modules/users";
import { TagRepository } from "@modules/tags";
import { BanRepository } from "@modules/bans";
import { SessionRepository } from "@modules/auth";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        repository: {
            games: GameRepository;
            users: UserRepository;
            tags: TagRepository;
            bans: BanRepository;
            sessions: SessionRepository;
        };
    }
}

export const repository = fp(
    async function repository(app) {
        const client = new MongoClient(config.database, {
            retryWrites: true,
            readPreference: "primaryPreferred",
            writeConcern: { w: "majority" },

            useBigInt64: true,
        });

        await client.connect();

        const db = client.db();
        if (!db) {
            throw new Error("Can't connect to the database");
        }

        app.addHook("onClose", async () => {
            await client.close();
        });

        const [games, users, tags, bans, sessions] = await Promise.all([
            GameRepository.init(db.collection("games")),
            UserRepository.init(db.collection("users")),
            TagRepository.init(db.collection("tags")),
            BanRepository.init(db.collection("bans")),
            SessionRepository.init(db.collection("sessions")),
        ]);

        app.decorate("repository", {
            games,
            users,
            tags,
            bans,
            sessions,
        });
    },
    { name: "repository" },
);
