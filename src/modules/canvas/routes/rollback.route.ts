import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { config } from "@core/config";
import { RollbackBanDurationError, RollbackUnavailableError } from "../errors";
import { ApiError, EntityNotFoundError } from "@core/errors/api";
import {
    AlreadyBannedError,
    InvalidDateError,
    NotAllowedError,
} from "@modules/bans/errors";
import { EndedError } from "@modules/game/errors";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game";
import { MAX_TIMESTAMP } from "@modules/game/entity";
import { issueBan, liveBan } from "@modules/bans";
import type { MongoBan } from "@modules/bans/entity";
import { getIpAddress, webhook } from "@utils";
import { revertPixels } from "../revert";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

const HOUR_MS = 60 * 60 * 1000;

/** Pixels per broadcast frame. Keeps one revert off a multi-megabyte message. */

export const rollback: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    {
        Body: {
            id: string;
            hours: number;
            ban?: boolean;
            reason?: string | null;
            until?: number | null;
            apply: boolean;
        };
    }
> = {
    method: "POST",
    url: "/rollback",
    schema: {
        body: {
            type: "object",
            /* `apply` is required rather than defaulted, so there is no way to
             * spell "just show me the count" that a typo can turn into a real
             * rollback. Fastify's AJV *strips* unknown properties rather than
             * rejecting them, so an optional `dryRun` misspelt as `dryrun`
             * would have silently been a live revert. */
            required: ["id", "hours", "apply"],
            additionalProperties: false,
            properties: {
                id: SNOWFLAKE_PARAM,
                hours: {
                    type: "number",
                    exclusiveMinimum: 0,
                    maximum: config.moderation.rollback.maxHours,
                },
                /* Optional, and finite when taken - `until` is required
                 * alongside it. A permanent ban is a decision on its own,
                 * made on the ban form where nothing else is happening at the
                 * same time; bundling it behind a checkbox on a destructive
                 * action is how one gets issued by accident. */
                ban: { type: "boolean" },
                reason: {
                    type: "string",
                    minLength: 1,
                    maxLength: 255,
                    nullable: true,
                },
                /* Bounded like every other timestamp: past it the ban's
                 * `Date` is invalid and the insert fails - after the revert
                 * has already rewritten the recording. */
                until: {
                    type: "integer",
                    nullable: true,
                    maximum: MAX_TIMESTAMP,
                },
                /* False answers "what would this touch?" without touching it.
                 * The count is the only way a moderator can tell a targeted
                 * revert from one that would erase half the canvas, so the UI
                 * asks first and only then offers the real thing. */
                apply: { type: "boolean" },
            },
        },
    },
    config: { rateLimit: limit("destructive") },
    async handler(request, response) {
        const {
            id,
            hours,
            ban = false,
            reason = null,
            until = null,
            apply,
        } = request.body;

        const app = request.server;
        const game = app.game;
        const canvas = app.canvas;

        /* Only the running season. An ended one has already been aggregated
         * into stats, and its canvas is a leftover being served until the next
         * season blanks it - rewriting it would change nothing that counts. */
        if (game.status !== GameStatus.Running) throw new EndedError();

        if (id === request.user!.id.toString()) throw new NotAllowedError(id);
        if (until !== null && until < Date.now())
            throw new InvalidDateError(until);
        // No permanent bans from here - see the note on the `ban` property.
        if (ban && until === null) throw new RollbackBanDurationError();

        const player = await app.repository.users.findById(BigInt(id));

        if (!player) throw new EntityNotFoundError("user");
        // Same rule as POST /bans: never act on a peer or a superior.
        if (player.role >= request.user!.role) throw new NotAllowedError(id);

        const filename = canvas.recording?.filename ?? game.recording;
        if (!filename) throw new RollbackUnavailableError();

        const since = Date.now() - hours * HOUR_MS;

        /* Banned before the revert, not after it. The replay and the rewrite
         * take seconds on a busy season and minutes on a large one, and the
         * player goes on placing throughout - placements `revertPixels`
         * deliberately keeps, since it cannot tell them from a player
         * repairing the damage. Issued afterwards, the ban also used the
         * `until` validated before all of that, so a short one could be
         * created already expired and be swept a minute later: the moderator
         * read "banned" off a player who was not. */
        let issued: MongoBan | null = null;
        /* The live ban that made this call skip issuing one. Reported rather
         * than folded into `ban: null`: a retry after a revert that failed
         * finds the ban the first attempt issued, and "no ban" was then what
         * the response and the webhook said about a player who had one. */
        let existing: MongoBan | null = null;
        if (ban && apply) {
            /* Whether the player is under a ban *now*, by the ban itself
             * rather than `player.banned`, which still names an expired ban
             * until the sweep clears it. An existing live ban stands; the
             * rollback goes ahead either way. */
            existing = await liveBan(app, player);
            if (!existing) {
                issued = await issueBan(app, {
                    player,
                    moderator: request.user!,
                    reason,
                    until: until !== null ? new Date(until) : null,
                }).catch((err) => {
                    if (err instanceof AlreadyBannedError) return null;
                    throw err;
                });

                // Lost to a concurrent ban: that one is the live ban now.
                if (!issued)
                    existing = await app.repository.bans.findActiveByPlayer(
                        player.id,
                    );
            }
        }

        let outcome: Awaited<ReturnType<typeof revertPixels>>;
        try {
            outcome = await revertPixels(
                app,
                player.id,
                since,
                filename,
                apply,
                /* The recording is rewritten without their work rather than
                 * having the repair appended on top of it. An append leaves
                 * the placements in the log forever, and everything downstream
                 * reads the log: the heat map stayed lit where the canvas had
                 * been cleared, and the season aggregation went on crediting a
                 * banned account with its pixels, its tag's share, and its
                 * achievements. The file this replaces is kept beside it - see
                 * `RecordingService.compact` for what that costs. */
                { compact: true },
            );
        } catch (err) {
            /* The ban above already landed - sessions revoked, webhook
             * posted. The error this still throws is real (nothing was
             * reverted), but without a line naming the ban a moderator seeing
             * only the error cannot tell this from a request that did nothing
             * at all. */
            if (issued) {
                /* And said to the caller, on the error itself: the status and
                 * the code stay the revert's own, but `details.ban` tells the
                 * moderator the player is banned and only the revert needs
                 * doing again. A 500's details are masked by the error
                 * handler, so this reaches only a refusal. */
                if (err instanceof ApiError)
                    err.data = {
                        ...err.data,
                        ban: {
                            id: issued.id.toString(),
                            until: issued.until?.getTime() ?? null,
                        },
                    };

                app.log.error(
                    {
                        err,
                        moderator: request.user!.id.toString(),
                        player: player.id.toString(),
                        ban: issued.id.toString(),
                    },
                    "canvas.rollback_failed_after_ban",
                );
            }

            throw err;
        }

        if (!outcome.applied) {
            return response.code(200).send({
                applied: false,
                since,
                pixels: outcome.pixels,
                user: player.id,
            });
        }

        app.log.warn(
            {
                moderator: request.user!.id.toString(),
                nickname: request.user!.username,
                player: player.id.toString(),
                hours,
                since,
                pixels: outcome.pixels,
                /* Null means the recording was left append-only, which for
                 * this route is a degraded outcome rather than a choice: the
                 * canvas was repaired but the log still holds what was undone,
                 * and every reader of it still will too. */
                removed: outcome.removed,
                banned: issued !== null,
                existingBan: existing?.id.toString() ?? null,
                ip: getIpAddress(request),
            },
            "canvas.rollback",
        );

        webhook.moderation
            .rollback({
                moderator: request.user!,
                player,
                hours,
                pixels: outcome.pixels,
                ban: issued,
                existingBan: existing,
                archived: outcome.removed !== null,
            })
            .catch(() => {});

        return response.code(200).send({
            applied: true,
            since,
            pixels: outcome.pixels,
            user: player.id,
            ban: issued,
            /* The live ban that was already in place when `ban` was asked
             * for, so this call issued none - an earlier attempt's, or
             * another moderator's. Null when no ban was asked for. */
            existingBan: existing,
            /* Whether the archive itself was actually rewritten, not just the
             * live canvas - `outcome.removed === null` is the same degraded,
             * append-only-log outcome the warn above already names. Surfaced
             * here (and on the webhook) rather than only in the server log,
             * since without it a caller has no way to tell this rollback
             * apart from one that fully purged the offender's work, and
             * season-end aggregation will go on reading whatever the archive
             * still holds either way. */
            archived: outcome.removed !== null,
        });
    },
};
