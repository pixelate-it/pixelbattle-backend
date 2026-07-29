import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "@modules/game/entity";
import { ReplaySession } from "../replay";

/**
 * One cursor per recording, kept between requests.
 *
 * A scrubber issues a stream of nearby timestamps, and a cursor that survives
 * makes each of those an incremental step instead of a replay from byte 0.
 * Only a couple are held: each carries checkpoint snapshots of the canvas.
 */
const MAX_SESSIONS = 2;
const sessions = new Map<string, ReplaySession>();

function sessionFor(filename: string) {
    let session = sessions.get(filename);

    if (!session) {
        session = ReplaySession.open(filename);
        sessions.set(filename, session);

        // Insertion order, so the least recently opened goes first.
        if (sessions.size > MAX_SESSIONS) {
            sessions.delete(sessions.keys().next().value!);
        }
    }

    return session;
}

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
                game: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
            },
        },
    },
    config: {
        /* Heavier than the live image: a seek can decode a stretch of the
         * recording. The per-session cursor and frame cache are what keep a
         * drag cheap, but the limit bounds a cold one. */
        rateLimit: {
            max: 10,
            timeWindow: "5s",
        },
    },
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

        const png = await sessionFor(filename).render(request.query.at);

        return (
            response
                .header("Content-Type", "image/png")
                /* A past moment of a finished season never changes, so it caches
                 * hard. The current season's recent history is still growing. */
                .header(
                    "Cache-Control",
                    game.status === GameStatus.Running
                        ? "public, max-age=15"
                        : "public, max-age=86400",
                )
                .code(200)
                .send(png)
        );
    },
};

/** Drops every cursor. Called when a season starts on top of the old one. */
export function resetHistorySessions() {
    sessions.clear();
}
