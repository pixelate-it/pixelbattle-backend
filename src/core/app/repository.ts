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

        /* Every repository is Postgres-backed as of this module (`stats`,
         * the last one - see the migration plan). `client`/`db` above are
         * kept connected but otherwise unused: removing them is the
         * deliberate final step of the migration plan's own Phase 3, gated
         * on the one-off data-migration script having actually run against
         * production, not a side effect of finishing the last module's
         * repository rewrite. */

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
            GameRepository.init(postgres),
            UserRepository.init(postgres),
            TagRepository.init(postgres),
            TagRequestRepository.init(postgres),
            SeasonStatsRepository.init(postgres),
            UserStatsRepository.init(postgres),
            BanRepository.init(postgres),
            SessionRepository.init(postgres),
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
