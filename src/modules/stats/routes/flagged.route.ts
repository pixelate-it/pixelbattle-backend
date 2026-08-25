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
    { Params: { id: string }; Querystring: { limit?: number; skip?: number } }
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
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                limit: { type: "integer", minimum: 1, maximum: 100 },
                skip: { type: "integer", minimum: 0, maximum: 100_000 },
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
        const { limit = 25, skip = 0 } = request.query;

        const game =
            request.params.id === "current"
                ? app.game
                : await app.repository.games.findById(
                      BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        const isLive = game.status === GameStatus.Running;

        /* Both branches build the *full* flagged set before paging - the
         * flags themselves are computed at read time (Wilson bound / SPRT
         * verdict), not stored, so there is no query Mongo or LiveStats can
         * run that returns "page 3 of the flagged ones" directly. Paging is
         * what keeps the response - and `hydrate`'s $in - down to one page
         * of players rather than the whole flagged set every time; a
         * thousands-strong list rendered in full is what made the frontend
         * slow to begin with. */
        if (isLive) {
            const all = app.stats.live.flaggedLive();

            return response.code(200).send({
                game: { _id: game._id, name: game.name, status: game.status },
                live: true,
                total: all.length,
                entries: await hydrate(app, all.slice(skip, skip + limit)),
            });
        }

        const rows = await app.repository.seasonStats.withBehaviorForGame(
            game._id,
        );

        const all = rows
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
            total: all.length,
            entries: await hydrate(app, all.slice(skip, skip + limit)),
        });
    },
};
