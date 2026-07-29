import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { config } from "@core/config";
import {
    EndedError,
    EntityNotFoundError,
    InvalidDateError,
    NotAllowedError,
    RollbackAcrossExpansionError,
    RollbackTooLargeError,
    RollbackUnavailableError,
} from "@core/errors/api";
// Leaf import - see the note in operations/pixel.op.ts.
import { GameStatus } from "@modules/game/entity";
import { issueBan } from "@modules/bans/issue";
import { Envelope } from "@proto";
import { broadcast, getIpAddress, webhook } from "@utils";
import { readRecordingEvents, recordingPath } from "../reader";
import { planRollback, rollbackTargets } from "../rollback";

const HOUR_MS = 60 * 60 * 1000;

/** Pixels per broadcast frame. Keeps one revert off a multi-megabyte message. */
const BROADCAST_CHUNK = 4096;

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
            dryRun?: boolean;
        };
    }
> = {
    method: "POST",
    url: "/rollback",
    schema: {
        body: {
            type: "object",
            required: ["id", "hours"],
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
                ban: { type: "boolean" },
                reason: {
                    type: "string",
                    minLength: 1,
                    maxLength: 255,
                    nullable: true,
                },
                until: { type: "integer", nullable: true },
                /* Answers "what would this touch?" without touching it. The
                 * count is the only way a moderator can tell a targeted revert
                 * from one that would erase half the canvas. */
                dryRun: { type: "boolean" },
            },
        },
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "10s",
        },
    },
    async handler(request, response) {
        const {
            id,
            hours,
            ban = false,
            reason = null,
            until = null,
            dryRun = false,
        } = request.body;

        const app = request.server;
        const game = app.game;
        const canvas = app.canvas;

        /* Only the running season. An ended one has already been aggregated
         * into stats, and its canvas is a leftover being served until the next
         * season blanks it - rewriting it would change nothing that counts. */
        if (game.status !== GameStatus.Running) throw new EndedError();

        if (id === request.user!._id.toString()) throw new NotAllowedError(id);
        if (until !== null && until < Date.now())
            throw new InvalidDateError(until);

        const player = await app.repository.users.findById(BigInt(id));

        if (!player) throw new EntityNotFoundError("user");
        // Same rule as POST /bans: never act on a peer or a superior.
        if (player.role >= request.user!.role) throw new NotAllowedError(id);

        const filename = canvas.recording?.filename ?? game.recording;
        if (!filename) throw new RollbackUnavailableError();

        const since = Date.now() - hours * HOUR_MS;

        const targets = rollbackTargets(canvas.pixels, player._id, since);

        if (targets.size > config.moderation.rollback.maxPixels) {
            throw new RollbackTooLargeError(
                targets.size,
                config.moderation.rollback.maxPixels,
            );
        }

        const plan = targets.size
            ? await planRollback(
                  readRecordingEvents(recordingPath(filename)),
                  targets,
                  since,
              )
            : { restore: [], expandedAfterCutoff: false };

        if (plan.expandedAfterCutoff)
            throw new RollbackAcrossExpansionError(since);

        if (dryRun) {
            return response.code(200).send({
                dryRun: true,
                since,
                pixels: plan.restore.length,
                user: player._id,
            });
        }

        /* Under the canvas lock so a concurrent sync() cannot encode half the
         * revert against one delta and half against the next. */
        await canvas.exclusive(async () => {
            for (const pixel of plan.restore) {
                canvas.setPixel(
                    {
                        id: pixel.id,
                        color: pixel.color,
                        author: pixel.author,
                        tag: pixel.tag,
                    },
                    pixel.placedAt,
                );
            }
        });

        const issued =
            ban && !player.banned
                ? await issueBan(app, {
                      player,
                      moderator: request.user!,
                      reason,
                      until: until !== null ? new Date(until) : null,
                  })
                : null;

        for (let i = 0; i < plan.restore.length; i += BROADCAST_CHUNK) {
            broadcast(
                Envelope.encode({
                    id: 0,
                    timestamp: Date.now(),
                    server: {
                        batch: {
                            pixels: plan.restore
                                .slice(i, i + BROADCAST_CHUNK)
                                .map(({ id, color }) => ({ id, color })),
                        },
                    },
                }).finish(),
            );
        }

        app.log.warn(
            {
                moderator: request.user!._id.toString(),
                nickname: request.user!.username,
                player: player._id.toString(),
                hours,
                since,
                pixels: plan.restore.length,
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
                pixels: plan.restore.length,
                ban: issued,
            })
            .catch(() => {});

        return response.code(200).send({
            since,
            pixels: plan.restore.length,
            user: player._id,
            ban: issued,
        });
    },
};
