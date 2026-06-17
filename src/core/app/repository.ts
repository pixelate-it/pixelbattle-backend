import fp from "fastify-plugin";
import fastifyMongodb from "@fastify/mongodb";
import { CanvasRepository } from "@modules/canvas";
import { GameRepository } from "@modules/game";
import { UserRepository } from "@modules/users";
import { TagRepository } from "@modules/tags";
import { BanRepository } from "@modules/bans";
import { SessionRepository } from "@modules/auth";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        repository: {
            canvas: CanvasRepository;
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
        await app.register(fastifyMongodb, {
            url: config.database,
            retryWrites: true,
            readPreference: "primaryPreferred",
            compressors: ["zstd"],
            zlibCompressionLevel: 3,
            writeConcern: { w: "majority" },

            useBigInt64: true
        });

        const db = app.mongo.db;
        if (!db) {
            throw new Error("Can't connect to the database");
        }

        const [canvas, games, users, tags, bans, sessions] = await Promise.all([
            CanvasRepository.init(db.collection("pixels")),
            GameRepository.init(db.collection("games")),
            UserRepository.init(db.collection("users")),
            TagRepository.init(db.collection("tags")),
            BanRepository.init(db.collection("bans")),
            SessionRepository.init(db.collection("sessions"))
        ]);

        app.decorate("repository", {
            canvas,
            games,
            users,
            tags,
            bans,
            sessions
        });
    },
    { name: "repository" }
);
