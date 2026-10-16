import type { FastifyInstance } from "fastify";
import { liftBan } from "./issue";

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
            try {
                /* The sessions end and the player is told only when this
                 * sweep is what actually unbanned them - see `liftBan`. A
                 * newer ban holds the pointer otherwise. */
                const lifted = await liftBan(
                    this.app,
                    ban.player,
                    ban.id,
                    null,
                );

                /* Not ours to lift, but expired all the same - and a live row
                 * nobody points at, which a failed lift leaves behind, is one
                 * too. Conditional: a moderator's unban landing after
                 * `expired()` read the list has already written who lifted it
                 * and when, and an unconditional write here replaced that with
                 * "nobody, just now". */
                if (!lifted)
                    await this.app.repository.bans.updateOne(
                        { id: ban.id, revokedAt: null },
                        { revokedBy: null, revokedAt: new Date() },
                    );
            } catch (err) {
                /* One ban failing must not hold up the rest of the list. Left
                 * unrevoked, so the next sweep lists it again. */
                this.app.log.error(
                    { err, ban: ban.id.toString() },
                    "bans.expire_one_failed",
                );
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
