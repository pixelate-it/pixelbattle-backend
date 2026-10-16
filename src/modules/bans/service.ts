import type { FastifyInstance } from "fastify";
import { notifyBanChange } from "./notify";
import { endSessions } from "./issue";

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
            /* Conditional on *this* ban still being the one the player points
             * at. `expired()` above read the list, and the loop then awaits a
             * write per entry - long enough for a moderator to issue a fresh
             * ban on the same player, which `POST /bans` lets them do because
             * this one's `until` has already passed. An unconditional clear
             * then nulls the pointer to that *live* ban, and `users.banned` is
             * the whole gate: bindUser refuses to populate `request.user` on
             * it, and pixel.op.ts throws UserBannedError on it. Clearing it
             * would silently unban an actively-banned account. */
            const cleared = await this.app.repository.users.updateOne(
                { id: ban.player, banned: ban.id },
                { banned: null },
            );

            /* Conditional for the same reason as the pointer above: a
             * moderator's unban landing after `expired()` read the list has
             * already written who lifted it and when, and an unconditional
             * write here replaced that with "nobody, just now". */
            await this.app.repository.bans.updateOne(
                { id: ban.id, revokedAt: null },
                { revokedBy: null, revokedAt: new Date() },
            );

            /* Only when this sweep is what actually unbanned them. A newer ban
             * holds the pointer otherwise, and telling that player's socket
             * they are clear would be a lie the next placement corrects. */
            if (cleared) {
                await endSessions(this.app, ban.player);
                notifyBanChange(ban.player, null);
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
