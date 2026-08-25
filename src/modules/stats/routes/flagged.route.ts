import type { FastifyInstance, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "@modules/game";
import type { PlayerRef } from "./serialize";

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
 * Every account the running season's calibrated SPRT read calls
 * `"suspicious"` on (`LiveStats.flaggedLive()`) - read-only triage, not a
 * moderation action. Gated at Academy+ rather than Moderator+: a list to
 * look at is not the same privilege as banning or rolling one back, both of
 * which still require Moderator+ (`canvas/routes/rollback.route.ts`,
 * `ProfileView`'s ban form).
 *
 * Live-only, deliberately: a moderator can only ever act on the season
 * still running (`POST /pixels/rollback` refuses anything else), so a
 * verdict for one already over had nowhere left to be acted on. A
 * persisted, Wilson-interval equivalent for a finished season used to be
 * exposed here and on a player's profile - both were retired together
 * (plans/unsteady-hand-plan.md) once that was the only thing either
 * surface still did.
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

        const running = game.status === GameStatus.Running;

        /* Nothing to triage for a season that isn't running - not a caller
         * mistake (asking about "current" between seasons is ordinary), so
         * this is a 200 with an empty list rather than an error, the same
         * way season.route.ts answers a not-yet-aggregated season. */
        if (!running) {
            return response.code(200).send({
                game: { _id: game._id, name: game.name, status: game.status },
                running: false,
                total: 0,
                entries: [],
            });
        }

        /* Builds the *full* flagged set before paging - the SPRT verdict is
         * computed at read time from LiveStats, not stored, so there is no
         * query that returns "page 3 of the flagged ones" directly. Paging
         * is what keeps `hydrate`'s $in down to one page of players rather
         * than the whole flagged set every time; a thousands-strong list
         * rendered in full is what made the frontend slow to begin with. */
        const all = app.stats.live.flaggedLive();

        return response.code(200).send({
            game: { _id: game._id, name: game.name, status: game.status },
            running: true,
            total: all.length,
            entries: await hydrate(app, all.slice(skip, skip + limit)),
        });
    },
};
