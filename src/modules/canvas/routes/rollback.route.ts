import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { config } from "@core/config";
import { RollbackBanDurationError, RollbackUnavailableError } from "../errors";
import { EntityNotFoundError } from "@core/errors/api";
import { InvalidDateError, NotAllowedError } from "@modules/bans/errors";
import { EndedError } from "@modules/game/errors";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game";
import { MAX_TIMESTAMP } from "@modules/game/entity";
import { issueBan, liveBan } from "@modules/bans";
import { getIpAddress, webhook } from "@utils";
import { revertPixels } from "../revert";
import { limit } from "@core/rate-limit";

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
                id: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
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

        const outcome = await revertPixels(
            app,
            player.id,
            since,
            filename,
            apply,
            /* The recording is rewritten without their work rather than
             * having the repair appended on top of it. An append leaves the
             * placements in the log forever, and everything downstream reads
             * the log: the heat map stayed lit where the canvas had been
             * cleared, and the season aggregation went on crediting a banned
             * account with its pixels, its tag's share, and its achievements.
             * The file this replaces is kept beside it - see
             * `RecordingService.compact` for what that costs. */
            { compact: true },
        );

        if (!outcome.applied) {
            return response.code(200).send({
                applied: false,
                since,
                pixels: outcome.pixels,
                user: player.id,
            });
        }

        /* The revert above already applied - the canvas was written and, with
         * `compact: true`, the recording was already rewritten. A failure
         * here must not read to the caller or the log as "nothing happened":
         * the 500 this still throws is real (the ban genuinely was not
         * issued), but without a line naming that the revert already landed,
         * a moderator seeing only a 500 has no way to tell the canvas apart
         * from one that was never touched, and might retry a rollback whose
         * archive has already been compacted. */
        let issued: Awaited<ReturnType<typeof issueBan>> | null;
        try {
            /* Whether the player is under a ban *now*, read after the revert
             * rather than from the row fetched before it - the replay can take
             * seconds - and by the ban itself rather than `player.banned`,
             * which still names an expired ban until the sweep clears it. That
             * pointer alone skipped the ban here, and the sweep then freed the
             * player the moderator had just asked to ban. */
            const fresh = ban
                ? await app.repository.users.findById(player.id)
                : null;
            issued =
                fresh && !(await liveBan(app, fresh))
                    ? await issueBan(app, {
                          player,
                          moderator: request.user!,
                          reason,
                          until: until !== null ? new Date(until) : null,
                      })
                    : null;
        } catch (err) {
            app.log.error(
                {
                    err,
                    moderator: request.user!.id.toString(),
                    player: player.id.toString(),
                    pixels: outcome.pixels,
                    removed: outcome.removed,
                },
                "canvas.rollback_ban_failed",
            );

            throw err;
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
                archived: outcome.removed !== null,
            })
            .catch(() => {});

        return response.code(200).send({
            applied: true,
            since,
            pixels: outcome.pixels,
            user: player.id,
            ban: issued,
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
