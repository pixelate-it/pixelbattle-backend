import type { FastifyInstance } from "fastify";
import { clients } from "@core/websocket";
import { Envelope } from "@proto";
import { SOCKET_OPEN } from "@core/websocket/types";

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

            const ws = clients.auth.get(ban.player);
            if (ws && ws.readyState === SOCKET_OPEN) {
                const message = Envelope.encode({
                    id: 0,
                    timestamp: Date.now(),
                    server: { user: { banned: 0 } },
                }).finish();

                ws.send(message);
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
