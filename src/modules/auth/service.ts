import type { FastifyInstance } from "fastify";

/** Mongo's TTL index expired a session this old; nothing else did. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** How often the sweep runs. Cheap and untimed, so once an hour is plenty. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Sweeps sessions Mongo's `expireAfterSeconds` TTL index used to expire on
 * its own - Postgres has no equivalent, so this is the replacement. Bulk
 * delete, so nothing here needs cache invalidation the way a targeted write
 * would: a session stale enough to sweep is, by definition, one nothing has
 * read recently enough for a stale cache entry to matter.
 */
export class SessionCleanupService {
    private interval?: Timer;

    private constructor(private readonly app: FastifyInstance) {}

    static create(app: FastifyInstance) {
        const service = new SessionCleanupService(app);

        /* sweep() can reject on a transient DB error - an unhandled
         * rejection is fatal under Bun and would take the whole process
         * (canvas, websocket, everything) down with it. */
        service.interval = setInterval(
            () =>
                void service
                    .sweep()
                    .catch((err) =>
                        app.log.error({ err }, "sessions.sweep_failed"),
                    ),
            SWEEP_INTERVAL_MS,
        );

        return service;
    }

    private async sweep() {
        const deleted =
            await this.app.repository.sessions.deleteStale(MAX_AGE_MS);

        if (deleted) this.app.log.info({ deleted }, "sessions.swept");
    }

    destroy() {
        clearInterval(this.interval);
    }
}
