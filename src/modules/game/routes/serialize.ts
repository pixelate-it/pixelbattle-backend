import { GameStatus, type MongoGame } from "../entity";

/**
 * Shared response shape for a game. Width/height are nested under `canvas` the
 * way clients have always consumed them; `ended` is kept alongside `status`
 * for clients that predate the lifecycle work.
 *
 * Dates and bigints are left as-is - the preSerialization hook in
 * `src/core/hooks` rewrites `_id` to `id` and Dates to epoch ms.
 */
export function serializeGame(game: MongoGame) {
    return {
        _id: game._id,
        name: game.name,
        status: game.status,
        /* "not placeable", not literally Ended - a client that predates
         * `status` uses this to decide whether to let people paint, and a
         * Scheduled or Cancelled game is no more placeable than a finished
         * one. The server rejects either way; this stops the old client
         * offering an action that can only fail. */
        ended: game.status !== GameStatus.Running,
        cooldown: game.cooldown,
        startsAt: game.startsAt,
        endsAt: game.endsAt,
        startedAt: game.startedAt,
        endedAt: game.endedAt,
        // Defensive read: a document written before the field existed, and not
        // yet backfilled, is an enabled season.
        tagsEnabled: game.tagsEnabled !== false,
        canvas: {
            width: game.width,
            height: game.height,
        },
    };
}
