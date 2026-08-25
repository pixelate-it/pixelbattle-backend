import type { FastifyInstance, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "@modules/game";
import { serializeSeasonRow, type PlayerRef } from "./serialize";

interface FlaggedEntry {
    user: bigint;
}

/** One batched lookup, same idiom as `season.route.ts`'s `hydrate`. */
async function hydrate<T extends FlaggedEntry>(app: FastifyInstance, entries: T[]) {
    const players = await app.repository.users.collection
        .find({ _id: { $in: entries.map((entry) => entry.user) } })
        .project<PlayerRef>({ _id: 1, username: 1, role: 1, avatar: 1 })
        .toArray();

    const byId = new Map(players.map((player) => [player._id, player]));

    return entries.map((entry) => {
        const player = byId.get(entry.user);

        return {
            ...entry,
            user: player
                ? {
                      _id: player._id,
                      username: player.username,
                      role: player.role,
                      avatar: player.avatar,
                  }
                : { _id: entry.user, username: null, role: null, avatar: null },
        };
    });
}

/**
 * Every account this season's calibrated bot-detection signals flagged
 * (plans/unsteady-hand-plan.md) - read-only triage, not a moderation action.
 * Gated at Academy+ rather than Moderator+: this only surfaces the same
 * numbers `GET /stats/users/:id` already hands a Moderator viewing one
 * profile at a time, and reading a list is not the same privilege as
 * banning or rolling one back - both of those still require Moderator+
 * (`canvas/routes/rollback.route.ts`, `ProfileView`'s ban form).
 *
 * A running season has no persisted rows - `flagBehavior`'s Wilson bound
 * only exists once `writeSeason` has run - so it reads `LiveStats`'
 * SPRT verdict instead, the two halves Phase 6 of the plan split for
 * exactly this reason.
 */
export const flagged: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "/seasons/:id/flagged",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    oneOf: [
                        { type: "string", const: "current" },
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$",
                        },
                    ],
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const app = request.server;

        const game =
            request.params.id === "current"
                ? app.game
                : await app.repository.games.findById(
                      BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        const isLive = game.status === GameStatus.Running;

        if (isLive) {
            return response.code(200).send({
                game: { _id: game._id, name: game.name, status: game.status },
                live: true,
                entries: await hydrate(app, app.stats.live.flaggedLive()),
            });
        }

        const rows = await app.repository.seasonStats.withBehaviorForGame(
            game._id,
        );

        const entries = rows
            .map((row) => ({ user: row.user, ...serializeSeasonRow(row, true) }))
            .filter(
                (row) =>
                    row.behavior?.flags.highReclaimRate ||
                    row.behavior?.flags.lowRunRate,
            );

        return response.code(200).send({
            game: {
                _id: game._id,
                name: game.name,
                status: game.status,
                endedAt: game.endedAt,
            },
            live: false,
            entries: await hydrate(app, entries),
        });
    },
};
