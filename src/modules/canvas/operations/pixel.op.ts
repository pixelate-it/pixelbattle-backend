import type {
    AppSocket,
    SocketConnection,
    WebSocketOperation,
} from "@core/websocket";
// Leaf import: the barrel re-exports `./types` as types only, and this is a value.
import { SOCKET_OPEN } from "@core/websocket/types";
import {
    UserBannedError,
    UserCooldownError,
    UserNotFoundError,
} from "@modules/users/errors.ws";
import { PixelOutOfBoundsError } from "../errors.ws";
import { GameNotRunningError } from "@modules/game/errors.ws";
// Leaf import, not the barrel: the game module's routes import the canvas
// module, so going through @modules/game would close an import cycle.
import { GameStatus } from "@modules/game/entity";
import { UserRole, type MongoUser } from "@modules/users";
import { Envelope } from "@proto";
import { metrics, translate } from "@utils";
import type { PlacementPublisher } from "../publisher";
import type { TemporaryId } from "@utils";
// Leaf import: the barrel pulls in the route tree, and this file is loaded from
// the websocket plugin.
import { pack } from "../coordinates";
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
async function authorize(connection: SocketConnection): Promise<MongoUser> {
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
    const auth = connection.auth;
    if (!auth?.sid || !connection.user) throw new UserNotFoundError();

    if (connection.app.game.status !== GameStatus.Running)
        throw new GameNotRunningError();

    /* Independent reads - neither's result decides whether the other runs -
     * so they go out together rather than one after the other. The session
     * lookup can turn out to have been wasted (a revoked session skips the
     * user lookup's result but not, now, its cost), which only happens on a
     * real revocation; a *forged* session id would need the signing key, and
     * per the note below was never reachable from outside anyway.
     *
     * `allSettled`, not `all`: firing both together must not couple their
     * *failures* together. A rejection from one is a repository outage or
     * similar, unrelated to what the other found - `all` would reject with
     * whichever side lost the race regardless of which query the caller
     * actually needs an answer from, so a users-table hiccup could turn a
     * clean "session revoked" into a raw, unrelated exception. Each side is
     * still checked in the same order as before, one query's failure only
     * surfacing once its result is the one actually needed. */
    const [sessionResult, userResult] = await Promise.allSettled([
        connection.app.repository.sessions.findById(BigInt(auth.sid)),
        connection.app.repository.users.findById(connection.user.id),
    ]);

    if (sessionResult.status === "rejected") throw sessionResult.reason;
    const session = sessionResult.value;

    /* Both halves, not just existence. A token names a user *and* a session,
     * and until this checked the pair, "your session was revoked" only meant
     * "some session, belonging to anybody, is gone" - so a token pairing one
     * account's `sub` with another's live `sid` was accepted as that account.
     * Forging one needs the signing key, so this was never reachable from
     * outside; it is checked because "this session is yours" is the invariant
     * the revocation path is built on, not because an attacker had a way in. */
    if (!session || session.userId !== connection.user.id)
        throw new UserNotFoundError(); /* !!! SESSION REVOKED !!! */

    if (userResult.status === "rejected") throw userResult.reason;
    const user = userResult.value;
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
    connection: SocketConnection,
    base: number,
): number | undefined {
    /* Nothing to hand back for staff - not even a deadline left over from
     * before a promotion, which the client would show as a cooldown. */
    if (user.role >= UserRole.Academy) return undefined;

    const penalty = timingPenalty(user, connection);
    const effective = base + penalty;

    cooldown.set(user.id, effective);

    // What the next interval is measured against - see TimingState.expected.
    expectCooldown(user.id, effective);

    return cooldown.get(user.id);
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
    pixel: { x: number; y: number; color: number };
    /** Pixels a mode added to this placement. Usually empty. */
    extra: readonly { x: number; y: number; color: number }[];
    cooldownUntil: number | undefined;
    /** The envelope this answers. Nullable exactly as the wire type is. */
    correlationId: number | null | undefined;
    socket: AppSocket;
    tid: TemporaryId;
    publisher: PlacementPublisher;
}) {
    /* Guarded the way `broadcast()` guards its own sends: this handler awaits
     * the database twice before getting here, which is time enough for the
     * player to have closed the tab, and there is no `error` listener on these
     * sockets to catch a write to a socket that has gone. */
    if (socket.readyState === SOCKET_OPEN)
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

    publisher.add(pack(pixel.x, pixel.y));
    for (const one of extra) publisher.add(pack(one.x, one.y));

    /* Coordinates, not list entries. `composePlacement` already collapses two
     * modes naming one neighbour, but it deliberately keeps an extra that names
     * the placement's own coordinate - that is a mode overriding what the player
     * aimed at, and it has to win the write. It is still one pixel on the canvas
     * and one delta in the recording, so counting it again here would have this
     * meter disagree with the file. */
    metrics.canvas.pixelsPlaced.inc(1 + countExtras(pixel, extra));
}

/**
 * How many of `extra` are pixels the placement itself does not already account
 * for.
 *
 * Shared by the meter above and the live stats mirror below, because those two
 * and the season-end replay of the recording all have to arrive at the same
 * number for an account - the behaviour signals the SPRT judges are built from
 * exactly these counts.
 */
function countExtras(
    pixel: { x: number; y: number },
    extra: readonly { x: number; y: number }[],
) {
    let count = 0;

    for (const one of extra)
        if (one.x !== pixel.x || one.y !== pixel.y) count++;

    return count;
}

export const pixel: WebSocketOperation = {
    payload: "pixel",
    async handler({ message, socket, connection, tid }) {
        const user = await authorize(connection);

        /* Again, after the await. authorize() read the status before its
         * database round trip, and a season can end inside that round trip:
         * the placement was then written onto the canvas, acked, charged a
         * cooldown and broadcast, while the recording it belonged to had
         * already been sealed - so the next flush dropped it
         * (`recording.chunk_dropped_no_file_handle`) and the archive, its
         * footer checksum and the served canvas disagreed from then on.
         *
         * `writable` as well as the status, because `end()` seals the file
         * first and flips the status only after an awaited database write -
         * fill and the mode sweep are held off that window by the canvas lock,
         * but setPixel never takes it. Nothing below awaits, so this holds up
         * to the write itself. */
        const recording = connection.app.canvas.recording;
        if (
            connection.app.game.status !== GameStatus.Running ||
            (recording && !recording.writable)
        )
            throw new GameNotRunningError();

        /* Thrown, not a silent return: a handler that resolves without
         * answering leaves the client waiting on this envelope's correlated
         * ack until CLIENT_ACK_TIMEOUT, which it can't tell apart from the
         * connection having gone quiet.
         *
         * A WebSocketError rather than a bare one, which is what this was.
         * The client saw no difference - both arrive as an unspecified error
         * envelope - but the server did: anything that is not a
         * WebSocketError is logged at error level as `ws.operation_failed`,
         * a line that means "a handler has a bug in it". A banned player
         * clicking the canvas is a rule working, and it was writing one of
         * those per click. */
        if (user.banned) throw new UserBannedError();

        /* Staff only skip the charge in `charge()`, so a deadline armed while
         * they were still a player would otherwise hold them back for up to
         * one more window after a promotion - the role is re-read on every
         * placement, the map entry is not. */
        if (user.role < UserRole.Academy && cooldown.has(user.id))
            throw new UserCooldownError(cooldown.get(user.id)!);

        /* This one and the three below it stay bare Errors on purpose, unlike
         * the refusals above. `op === "pixel"` is what dispatched this handler
         * and protobufjs's oneof getter only answers with a field it has set,
         * while `Pixel`'s three numbers default to 0 rather than to absent -
         * so neither condition is reachable from the wire. They are assertions
         * about the dispatch layer's invariant, and if one fires it really is
         * the bug `ws.operation_failed` says it is. */
        const { pixel } = message.client!;
        if (!pixel) throw new Error("Missing pixel payload");

        const { x, y, color: wire } = pixel;

        if (
            typeof x !== "number" ||
            typeof y !== "number" ||
            typeof wire !== "number"
        )
            throw new Error("Invalid pixel data");

        /* 24 bits, once, here. The wire field is a uint32 and the canvas keeps
         * only the low 24 bits of it, but this value went on to the ack, the
         * log and the live behaviour accumulators unmasked - so one visible
         * colour could arrive as 256 distinct ones, the live colour entropy
         * and run rate the moderators' flagged list is built on could be
         * pushed around at will, and both disagreed with the season-end
         * replay, which reads the canvas' 24 bits. `POST /pixels/fill` already
         * caps its colour at 0xffffff. */
        const color = wire & 0xffffff;
        if (!connection.app.canvas.contains(x, y))
            throw new PixelOutOfBoundsError({
                width: connection.app.canvas.width,
                height: connection.app.canvas.height,
                minX: connection.app.canvas.minX,
                minY: connection.app.canvas.minY,
            });

        /* No second existence check here. The bounds test above is the whole
         * question - `pixels` holds an entry only for a pixel somebody has
         * painted, so asking it whether this one "exists" refused every
         * placement onto blank canvas, which is most of them. */

        /* Everything the season's modes have to say about this placement, in
         * one fold: a refusal throws from here, and what comes back is the
         * color to write, any pixels to write with it, and what to charge. A
         * season without modes returns the placement untouched. */
        const composed = composePlacement(
            connection.app.modes?.active() ?? [],
            connection.app.game.cooldown,
            { x, y, color, user },
        );

        const cooldownUntil = charge(user, connection, composed.cooldown);

        /* A season with the tag war off attributes nothing, so no tag can gain
         * ground on the canvas. Defensive `!== false`: a game document written
         * before the field existed is an enabled season. */
        const tagsEnabled = connection.app.game.tagsEnabled !== false;

        /* Staff carry their tag like anyone else. They already bypass the
         * cooldown, which is the advantage that actually matters; excluding
         * them from attribution as well mostly meant nobody who runs the game
         * could take part in - or test - the tag war. Moderation *fills* stay
         * unattributed, since those place thousands of pixels at once (see
         * routes/fill.route.ts). */
        const tag = tagsEnabled ? user.tag : null;

        connection.app.canvas.setPixel({
            x,
            y,
            color: composed.color,
            tag,
            author: user.id,
        });

        /* Attributed to the player exactly as the pixel they aimed at is: an
         * extra is their placement too, just somewhere a mode decided.
         * `composePlacement` bounds-checks every extra itself against
         * `ctx.canvas`, the same canvas as `connection.app.canvas`, so
         * `composed.extra` is already safe for `setPixel`'s no-bounds-check
         * contract by the time it reaches here. */
        for (const extra of composed.extra) {
            connection.app.canvas.setPixel({
                x: extra.x,
                y: extra.y,
                color: extra.color,
                tag,
                author: user.id,
            });
        }

        /* Past this point the pixel is on the canvas and the cooldown is
         * spent, so the listeners below must not be able to stop `announce()`:
         * a throw from one used to skip the ack and the broadcast both, and
         * the player saw a refusal for a pixel everyone else would only see
         * on their next image fetch. */
        try {
            listen(x, y);
        } catch (err) {
            connection.log.error({ err }, "pixel.listener_failed");
        }

        connection.log.info(
            {
                x,
                y,
                id: user.id.toString(),
                nickname: user.username,
                tag: tag?.toString() ?? "-",
                color: translate.string(composed.color),
                ip: connection.address,
            },
            "pixel.place",
        );

        announce({
            pixel: { x, y, color: composed.color },
            extra: composed.extra,
            cooldownUntil,
            correlationId: message.id,
            socket,
            tid,
            publisher: connection.app.publisher,
        });

        // Takes the coordinates: a hoisted function loses their narrowing.
        function listen(x: number, y: number) {
            /* Modes that track what is on the canvas hear about it here. Optional
             * chaining for the same reason stats is: the operation has to keep
             * working without the plugin. Caught on its own, so a mode's bug
             * does not also cost the live stats below this placement. */
            try {
                connection.app.modes?.notify(
                    new Set([
                        pack(x, y),
                        ...composed.extra.map((extra) =>
                            pack(extra.x, extra.y),
                        ),
                    ]),
                );
            } catch (err) {
                connection.log.error({ err }, "pixel.listener_failed");
            }

            /* Live season totals, and the live mirror of the bot-detection
             * signals (plans/unsteady-hand-plan.md) - both keyed off this same
             * placement. Counted here because an overwritten pixel leaves no
             * trace on the canvas, so neither has any other live source. The
             * heat map is deliberately *not* counted here - it follows flushes, so
             * that it matches a replay of the recording (see LiveStats). Optional
             * chaining: the operation must keep working without the stats plugin.
             * Every extra is its own delta on disk and its own placement to
             * aggregate.ts's replay, so it gets its own record() call here too -
             * otherwise the live mirror undercounts an account using a mode that
             * produces extras, disagreeing with the season-end totals for
             * exactly the accounts this exists to flag. */
            connection.app.stats?.live.record(user.id, x, y, composed.color);
            for (const extra of composed.extra) {
                /* Already recorded, just above: a mode may name the coordinate the
                 * player aimed at in order to override its colour, and that is still
                 * one placement. Recording it twice gave the account an extra
                 * placement, an extra same-colour run and an extra zero-interval
                 * sample - which the season-end replay of the recording, where it is
                 * one delta, never sees. */
                if (extra.x === x && extra.y === y) continue;

                connection.app.stats?.live.record(
                    user.id,
                    extra.x,
                    extra.y,
                    extra.color,
                );
            }
        }
    },
};
