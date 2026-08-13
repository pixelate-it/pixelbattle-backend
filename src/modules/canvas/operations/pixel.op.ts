import { type WebSocketOperation } from "@core/app";
import { EntityNotFoundError } from "@core/errors/api";
import { UserNotFoundError, UserCooldownError } from "@core/errors/websocket";
import {
    GameNotRunningError,
    PixelOutOfBoundsError,
} from "@core/errors/websocket";
// Leaf import, not the barrel: the game module's routes import the canvas
// module, so going through @modules/game would close an import cycle.
import { GameStatus } from "@modules/game/entity";
import { UserRole, type MongoUser } from "@modules/users";
import { Envelope } from "@proto";
import { broadcast, getIpAddress, translate, webhook } from "@utils";
import { config } from "@core/config";
import type { FastifyRequest } from "fastify";
// Leaf import: the barrel pulls in the route tree, and this file is loaded from
// the websocket plugin.
import { placementCooldown as cooldown } from "../cooldown";

const TIMING_SWEEP_IDLE_MS = 30 * 60 * 1000;
const timing = new Map<bigint, { lastAt: number; streak: number }>();

setInterval(() => {
    const now = Date.now();
    for (const [userId, state] of timing) {
        if (now - state.lastAt > TIMING_SWEEP_IDLE_MS) timing.delete(userId);
    }
}, TIMING_SWEEP_IDLE_MS);

function timingPenalty(
    user: MongoUser,
    expectedCooldown: number,
    request: FastifyRequest,
): number {
    const now = Date.now();
    const state = timing.get(user._id);

    if (!state) {
        timing.set(user._id, { lastAt: now, streak: 0 });
        return 0;
    }

    const delta = now - state.lastAt;
    const drift = Math.abs(delta - expectedCooldown);
    const suspicious = drift <= config.security.timing.jitterToleranceMs;

    state.streak = suspicious ? state.streak + 1 : 0;
    state.lastAt = now;

    if (state.streak < config.security.timing.streakThreshold) return 0;

    const strikeIndex =
        state.streak - config.security.timing.streakThreshold + 1;
    const penalty = Math.min(
        config.security.timing.basePenaltyMs * strikeIndex,
        config.security.timing.maxPenaltyMs,
    );

    request.server.log.info(
        {
            id: user._id.toString(),
            streak: state.streak,
            driftMs: drift,
            penaltyMs: penalty,
            enforced: config.security.timing.enforcePenalty,
        },
        "pixel.suspicious_timing",
    );

    // Only alert on the transition (the first placement that crosses the
    // threshold), not on every subsequent suspicious pixel in the streak -
    // the log line above still fires every time for the full trail.
    if (state.streak === config.security.timing.streakThreshold)
        webhook.security
            .suspiciousTiming({
                player: user,
                streak: state.streak,
                driftMs: drift,
            })
            .catch(() => {});

    return config.security.timing.enforcePenalty ? penalty : 0;
}

export const pixel: WebSocketOperation = {
    payload: "pixel",
    async handler({ message, socket, request, tid }) {
        /* Read once and guarded: `auth` is null whenever the token did not
         * verify at connect time, which an authenticated-looking client
         * reaches all on its own - the access token expires while the tab is
         * open, the reconnect races its own refresh, and the socket comes up
         * unauthenticated while the page still believes it is signed in. Every
         * placement then threw a TypeError instead of an error the client
         * could be told about, and since only a WebSocketError is answered,
         * the ack the client was waiting on simply never came: five seconds
         * later it declared the connection dead and reconnected, into exactly
         * the same state. */
        const auth = request.auth;
        if (!auth?.sid || !request.user) throw new UserNotFoundError();

        /* Cheap, but deliberately behind the identity check: an unauthenticated
         * socket has no business learning the season's state from which error
         * it gets back. Still ahead of the session and user lookups, so a
         * closed season costs no database round-trip. */
        if (request.server.game.status !== GameStatus.Running)
            throw new GameNotRunningError();

        const session = await request.server.repository.sessions.findById(
            BigInt(auth.sid),
        );
        if (!session)
            throw new UserNotFoundError(); /* !!! SESSION REVOKED !!! */

        const user = await request.server.repository.users.findById(
            request.user._id,
        );
        if (!user) throw new UserNotFoundError();
        if (user.banned) return;

        if (cooldown.has(user._id))
            throw new UserCooldownError(cooldown.get(user._id)!);

        const { pixel } = message.client!;
        if (!pixel) return;

        const { id, color } = pixel;

        if (typeof id !== "number" || typeof color !== "number")
            return console.error("Invalid pixel data");
        if (
            id < 0 ||
            id >= request.server.canvas.width * request.server.canvas.height
        )
            throw new PixelOutOfBoundsError(
                request.server.canvas.width * request.server.canvas.height - 1,
            );

        const px = request.server.canvas.getPixel(id);
        if (!px) throw new EntityNotFoundError("pixel");

        if (user.role < UserRole.Academy) {
            const penalty = timingPenalty(
                user,
                request.server.game.cooldown,
                request,
            );
            cooldown.set(user._id, request.server.game.cooldown + penalty);
        }

        const cooldownUntil = cooldown.get(user._id);

        /* A season with the tag war off attributes nothing, so no tag can gain
         * ground on the canvas. Defensive `!== false`: a game document written
         * before the field existed is an enabled season. */
        const tagsEnabled = request.server.game.tagsEnabled !== false;

        /* Staff carry their tag like anyone else. They already bypass the
         * cooldown, which is the advantage that actually matters; excluding
         * them from attribution as well mostly meant nobody who runs the game
         * could take part in - or test - the tag war. Moderation *fills* stay
         * unattributed, since those place thousands of pixels at once (see
         * routes/fill.route.ts). */
        const tag = tagsEnabled ? user.tag : null;

        request.server.canvas.setPixel({
            id,
            color,
            tag,
            author: user._id,
        });

        /* Live season totals. Counted here because an overwritten pixel leaves
         * no trace on the canvas, so "placed" has no other live source. The
         * heat map is deliberately *not* counted here - it follows flushes, so
         * that it matches a replay of the recording (see LiveStats). Optional
         * chaining: the operation must keep working without the stats plugin. */
        request.server.stats?.live.record(user._id);

        const { x, y } = request.server.canvas.startPointXY(id);

        request.server.log.info(
            {
                x,
                y,
                id: user._id.toString(),
                nickname: user.username,
                tag: tag?.toString() ?? "-",
                color: translate.string(color),
                ip: getIpAddress(request),
            },
            "pixel.place",
        );

        const sp = { id, color };

        const authorMessage = Envelope.encode({
            id: tid.nextId,
            timestamp: Date.now(),
            correlationId: message.id,
            server: {
                pixel: sp,
                ...(cooldownUntil !== undefined && {
                    cooldown: { until: cooldownUntil },
                }),
            },
        }).finish();

        const broadcastMessage = Envelope.encode({
            id: 0,
            timestamp: Date.now(),
            server: {
                pixel: sp,
            },
        }).finish();

        broadcast((client) =>
            client === socket ? authorMessage : broadcastMessage,
        );
    },
};
