import fp from "fastify-plugin";
import { createDatabase } from "@core/database/connection";
import { GameRepository } from "@modules/game";
import { UserRepository } from "@modules/users";
import { TagRepository, TagRequestRepository } from "@modules/tags";
import { BanRepository } from "@modules/bans";
import { SessionRepository } from "@modules/auth";
import { SeasonStatsRepository, UserStatsRepository } from "@modules/stats";
import { TerritoryRepository } from "@modules/territories";
import { config } from "@core/config";
import { metrics } from "@utils";

declare module "fastify" {
    interface FastifyInstance {
        repository: {
            games: GameRepository;
            users: UserRepository;
            tags: TagRepository;
            tagRequests: TagRequestRepository;
            seasonStats: SeasonStatsRepository;
            userStats: UserStatsRepository;
            territories: TerritoryRepository;
            bans: BanRepository;
            sessions: SessionRepository;
        };
    }
}

export const repository = fp(
    async function repository(app) {
        const postgres = createDatabase(
            config.database,
            config.databasePool,
            (err) => app.log.error({ err }, "db.idle_client_error"),
        );
        /* The stats tables get a pool of their own, for its statement
         * timeout - see `config.stats.statementTimeoutMs`. Small: only the
         * aggregation job writes here, one season at a time. */
        const statsPostgres = createDatabase(
            config.database,
            {
                ...config.databasePool,
                max: 2,
                statementTimeoutMs: config.stats.statementTimeoutMs,
            },
            (err) => app.log.error({ err }, "db.idle_client_error"),
        );
        app.addHook("onClose", async () => {
            await Promise.all([postgres.destroy(), statsPostgres.destroy()]);
        });

        const [
            games,
            users,
            tags,
            tagRequests,
            seasonStats,
            userStats,
            territories,
            bans,
            sessions,
        ] = await Promise.all([
            GameRepository.init(postgres),
            UserRepository.init(postgres),
            TagRepository.init(postgres),
            TagRequestRepository.init(postgres),
            SeasonStatsRepository.init(statsPostgres),
            UserStatsRepository.init(statsPostgres),
            // Written by the same aggregation job, so on the same pool.
            TerritoryRepository.init(statsPostgres),
            BanRepository.init(postgres),
            SessionRepository.init(postgres),
        ]);

        const all = {
            games,
            users,
            tags,
            tagRequests,
            seasonStats,
            userStats,
            territories,
            bans,
            sessions,
        };

        app.decorate("repository", all);

        const repos = Object.values(all);
        metrics.db.cacheEntries.bind(() =>
            repos.reduce((sum, repo) => sum + repo.cacheSize, 0),
        );
        metrics.db.pendingWrites.bind(() =>
            repos.reduce((sum, repo) => sum + repo.pendingWrites, 0),
        );
    },
    { name: "repository" },
);
