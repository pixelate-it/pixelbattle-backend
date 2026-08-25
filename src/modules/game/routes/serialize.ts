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
        /* The season's own settings, not the manifests - a client needs the
         * palette *this* season allows, and for a finished season this is the
         * only record of what it was played under. Same defensive read as
         * tagsEnabled. */
        modes: game.modes ?? [],
        canvas: {
            width: game.width,
            height: game.height,
            /* The canvas' top-left corner, in the coordinates a pixel is
             * named by. With the size it says which part of the plane this
             * season covers, which is what a client needs to place the served
             * image and to tell a paintable coordinate from one off the edge.
             * Same defensive read as tagsEnabled: zero is what a document
             * written before the field means. */
            minX: game.minX ?? 0,
            minY: game.minY ?? 0,
        },
    };
}
