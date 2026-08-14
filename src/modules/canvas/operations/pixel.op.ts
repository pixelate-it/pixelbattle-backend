import { type WebSocketOperation } from "@core/app";
import { EntityNotFoundError } from "@core/errors/api";
import { UserCooldownError, UserNotFoundError } from "@modules/users/errors.ws";
import { PixelOutOfBoundsError } from "../errors.ws";
import { GameNotRunningError } from "@modules/game/errors.ws";
// Leaf import, not the barrel: the game module's routes import the canvas
// module, so going through @modules/game would close an import cycle.
import { GameStatus } from "@modules/game/entity";
import { UserRole, type MongoUser } from "@modules/users";
import { Envelope } from "@proto";
import { getIpAddress, metrics, translate } from "@utils";
import type { PlacementPublisher } from "../publisher";
import type { FastifyRequest } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import type { TemporaryId } from "@utils";
// Leaf import: the barrel pulls in the route tree, and this file is loaded from
// the websocket plugin.
import { placementCooldown as cooldown } from "../cooldown";
import { composePlacement } from "@modules/modes";
import { expectCooldown, timingPenalty } from "./timing";

/**
 * The player behind this socket, or a `WebSocketError` explaining why there
 * isn't one that may place right now.
 *
 * Ordered cheapest-first, and deliberately so: an unauthenticated socket has no
 * business learning the season's state from which error it gets back, and a
 * closed season should cost no database round-trip.
 */
async function authorize(request: FastifyRequest): Promise<MongoUser> {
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

    if (request.server.game.status !== GameStatus.Running)
        throw new GameNotRunningError();

    const session = await request.server.repository.sessions.findById(
        BigInt(auth.sid),
    );
    if (!session) throw new UserNotFoundError(); /* !!! SESSION REVOKED !!! */

    const user = await request.server.repository.users.findById(
        request.user._id,
    );
    if (!user) throw new UserNotFoundError();

    return user;
}

/**
 * Charges this placement's cooldown and returns the deadline to hand back.
 *
 * Staff are exempt, which is why nothing here runs for them - including the
 * timing heuristic, whose whole premise is a cooldown to be suspiciously
 * punctual about.
 */
function charge(
    user: MongoUser,
    request: FastifyRequest,
    base: number,
): number | undefined {
    if (user.role < UserRole.Academy) {
        const penalty = timingPenalty(user, request);
        const effective = base + penalty;

        cooldown.set(user._id, effective);

        // What the next interval is measured against - see TimingState.expected.
        expectCooldown(user._id, effective);
    }

    return cooldown.get(user._id);
}

/**
 * Sends the placing socket its correlated ack, and queues the pixel for
 * everybody else.
 *
 * The cooldown deadline rides only on the ack: it is authoritative per-user
 * state, and nobody else's client has any use for it. The ack is also the one
 * frame that cannot wait - the client settles its pending placement against it
 * and gives up on the connection after `CLIENT_ACK_TIMEOUT` - so it stays a
 * unicast send per placement, which costs one write however many people are
 * watching.
 *
 * The crowd's copy goes through `PlacementPublisher` instead of a broadcast of
 * its own. **The author is in that batch too**, and so sees its own pixel
 * twice: the closure this used to run (`client === socket ? ack : copy`)
 * existed precisely to avoid that, but a batch carries many authors and none
 * of them can be cheaply excluded from it. Harmless - the frontend's
 * `setPixelPending` is idempotent, and `fill` and rollback have always gone
 * out to the moderator who triggered them.
 */
function announce({
    pixel,
    extra,
    cooldownUntil,
    correlationId,
    socket,
    tid,
    publisher,
}: {
    pixel: { id: number; color: number };
    /** Pixels a mode added to this placement. Usually empty. */
    extra: readonly { id: number; color: number }[];
    cooldownUntil: number | undefined;
    /** The envelope this answers. Nullable exactly as the wire type is. */
    correlationId: number | null | undefined;
    socket: WebSocket;
    tid: TemporaryId;
    publisher: PlacementPublisher;
}) {
    /* Guarded the way `broadcast()` guards its own sends: this handler awaits
     * the database twice before getting here, which is time enough for the
     * player to have closed the tab, and there is no `error` listener on these
     * sockets to catch a write to a socket that has gone. */
    if (socket.readyState === socket.OPEN)
        socket.send(
            Envelope.encode({
                id: tid.nextId,
                timestamp: Date.now(),
                correlationId,
                server: {
                    pixel,
                    ...(cooldownUntil !== undefined && {
                        cooldown: { until: cooldownUntil },
                    }),
                },
            }).finish(),
        );

    publisher.add(pixel.id);
    for (const one of extra) publisher.add(one.id);

    metrics.canvas.pixelsPlaced.inc(1 + extra.length);
}

export const pixel: WebSocketOperation = {
    payload: "pixel",
    async handler({ message, socket, request, tid }) {
        const user = await authorize(request);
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

        /* No second existence check here. The bounds test above is the whole
         * question - `pixels` holds an entry only for a pixel somebody has
         * painted, so asking it whether this one "exists" refused every
         * placement onto blank canvas, which is most of them. */

        /* Everything the season's modes have to say about this placement, in
         * one fold: a refusal throws from here, and what comes back is the
         * color to write, any pixels to write with it, and what to charge. A
         * season without modes returns the placement untouched. */
        const composed = composePlacement(
            request.server.modes?.active() ?? [],
            request.server.game.cooldown,
            { id, color, user },
        );

        const cooldownUntil = charge(user, request, composed.cooldown);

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
            color: composed.color,
            tag,
            author: user._id,
        });

        /* Attributed to the player exactly as the pixel they aimed at is: an
         * extra is their placement too, just somewhere a mode decided. */
        for (const extra of composed.extra) {
            request.server.canvas.setPixel({
                id: extra.id,
                color: extra.color,
                tag,
                author: user._id,
            });
        }

        /* Modes that track what is on the canvas hear about it here. Optional
         * chaining for the same reason stats is: the operation has to keep
         * working without the plugin. */
        request.server.modes?.notify(
            new Set([id, ...composed.extra.map((extra) => extra.id)]),
        );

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
                color: translate.string(composed.color),
                ip: getIpAddress(request),
            },
            "pixel.place",
        );

        announce({
            pixel: { id, color: composed.color },
            extra: composed.extra,
            cooldownUntil,
            correlationId: message.id,
            socket,
            tid,
            publisher: request.server.publisher,
        });
    },
};
