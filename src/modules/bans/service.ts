import type { FastifyInstance } from "fastify";
import { clients } from "@core/websocket";
import { Envelope } from "@proto";
import { SOCKET_OPEN } from "@core/websocket/types";

export class BanService {
    private interval?: Timer;

    private constructor(private readonly app: FastifyInstance) {}

    static create(app: FastifyInstance) {
        const service = new BanService(app);

        service.interval = setInterval(() => service.expire(), 60_000);

        return service;
    }

    private async expire() {
        const expired = await this.app.repository.bans.expired();
        if (!expired.length) return;

        for (const ban of expired) {
            await this.app.repository.users.updateOne(
                { _id: ban.player },
                { $set: { banned: null } },
            );

            await this.app.repository.bans.updateOne(
                { _id: ban._id },
                { $set: { revokedBy: null, revokedAt: new Date() } },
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
