import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "@modules/game";
import { getReplaySession } from "../replay";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { getClientKey } from "@utils";

export const getHistory: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { at: number; game?: string } }
> = {
    method: "GET",
    url: "/history.png",
    schema: {
        querystring: {
            type: "object",
            required: ["at"],
            additionalProperties: false,
            properties: {
                // Epoch ms, matching every other timestamp on the API.
                at: { type: "integer", minimum: 0 },
                game: SNOWFLAKE_PARAM,
            },
        },
    },
    config: { rateLimit: limit("heavy") },
    async handler(request, response) {
        const game = request.query.game
            ? await request.server.repository.games.findById(
                  BigInt(request.query.game),
              )
            : request.server.game;

        if (!game) throw new EntityNotFoundError("game");

        /* A running season is still being appended to, so the live recording
         * handle knows the file; a finished one only has what the document
         * kept. Same fallback the stats seeding uses. */
        const filename =
            game.status === GameStatus.Running
                ? (request.server.canvas.recording?.filename ?? game.recording)
                : game.recording;

        if (!filename) throw new EntityNotFoundError("recording");

        // Charged to the address - see CALLER_BUDGET_MS in replay.ts.
        const caller = getClientKey(request);
        const frame = await getReplaySession(filename, caller).renderFrame(
            request.query.at,
            caller,
        );

        return (
            response
                .header("Content-Type", "image/png")
                /* Where the frame's top-left pixel sits on the plane - see
                 * `renderFrame`. The image says how big the window was, not
                 * where; exposed to the frontend's origin in `plugins`. */
                .header("X-Canvas-Min-X", String(frame.minX))
                .header("X-Canvas-Min-Y", String(frame.minY))
                /* A past moment of a finished season never changes, so it caches
                 * hard. The current season's recent history is still growing. */
                .header(
                    "Cache-Control",
                    game.status === GameStatus.Running
                        ? "public, max-age=15"
                        : "public, max-age=86400",
                )
                .code(200)
                .send(frame.png)
        );
    },
};
