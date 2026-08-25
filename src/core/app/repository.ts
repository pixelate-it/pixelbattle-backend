import fp from "fastify-plugin";
import { MongoClient } from "mongodb";
import { createDatabase } from "@core/database/connection";
import { GameRepository } from "@modules/game";
import { UserRepository } from "@modules/users";
import { TagRepository, TagRequestRepository } from "@modules/tags";
import { BanRepository } from "@modules/bans";
import { SessionRepository } from "@modules/auth";
import { SeasonStatsRepository, UserStatsRepository } from "@modules/stats";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        repository: {
            games: GameRepository;
            users: UserRepository;
            tags: TagRepository;
            tagRequests: TagRequestRepository;
            seasonStats: SeasonStatsRepository;
            userStats: UserStatsRepository;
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

        // Transitional: alongside the MongoClient above until every
        // repository is ported (see the migration plan). Each repository
        // still not on Postgres is `MongoBaseRepository`-backed and never
        // touches this.
        const postgres = createDatabase(config.postgres);
        app.addHook("onClose", async () => {
            await postgres.destroy();
        });

        const [
            games,
            users,
            tags,
            tagRequests,
            seasonStats,
            userStats,
            bans,
            sessions,
        ] = await Promise.all([
            GameRepository.init(db.collection("games")),
            UserRepository.init(postgres),
            TagRepository.init(db.collection("tags")),
            TagRequestRepository.init(db.collection("tag_requests")),
            SeasonStatsRepository.init(db.collection("user_season_stats")),
            UserStatsRepository.init(db.collection("user_stats")),
            BanRepository.init(db.collection("bans")),
            SessionRepository.init(db.collection("sessions")),
        ]);

        app.decorate("repository", {
            games,
            users,
            tags,
            tagRequests,
            seasonStats,
            userStats,
            bans,
            sessions,
        });
    },
    { name: "repository" },
);
