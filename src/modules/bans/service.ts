import type { FastifyInstance } from "fastify";
import { notifyBanChange } from "./notify";

export class BanService {
    private interval?: Timer;

    private constructor(private readonly app: FastifyInstance) {}

    static create(app: FastifyInstance) {
        const service = new BanService(app);

        /* expire() can reject on a transient DB error - an unhandled
         * rejection is fatal under Bun and would take the whole process
         * (canvas, websocket, everything) down with it. */
        service.interval = setInterval(
            () =>
                void service
                    .expire()
                    .catch((err) =>
                        app.log.error({ err }, "bans.expire_failed"),
                    ),
            60_000,
        );

        return service;
    }

    private async expire() {
        const expired = await this.app.repository.bans.expired();
        if (!expired.length) return;

        for (const ban of expired) {
            await this.app.repository.users.updateOne(
                { id: ban.player },
                { banned: null },
            );

            await this.app.repository.bans.updateOne(
                { id: ban.id },
                { revokedBy: null, revokedAt: new Date() },
            );

            notifyBanChange(ban.player, null);
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
