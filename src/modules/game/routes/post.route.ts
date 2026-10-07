import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    CanvasTooLargeError,
    InvalidGameStateError,
    InvalidScheduleError,
} from "../errors";
import { config } from "@core/config";
// Leaf import - see the note in expand.route.ts.
import { MAX_CANVAS_AREA } from "@modules/canvas";
import { MAX_TIMESTAMP } from "../entity";
import { checkSeasonSize, resolveModeConfigs } from "@modules/modes";
import { serializeGame } from "./serialize";
import { assertNotPast } from "./past";
import { limit } from "@core/rate-limit";

interface Body {
    name?: string;
    cooldown?: number;
    width?: number;
    height?: number;
    minX?: number;
    minY?: number;
    startsAt: number;
    endsAt?: number | null;
    tagsEnabled?: boolean;
    modes?: { id: string; config?: Record<string, unknown> }[];
}

export const post: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: Body }
> = {
    method: "POST",
    url: "/",
    schema: {
        body: {
            type: "object",
            required: ["startsAt"],
            additionalProperties: false,
            properties: {
                name: { type: "string", minLength: 1, maxLength: 32 },
                cooldown: { type: "integer", minimum: 100, maximum: 60000 },
                width: { type: "integer", minimum: 8, maximum: 4096 },
                height: { type: "integer", minimum: 8, maximum: 4096 },

                /* Where the canvas starts, in the coordinates a pixel is named
                 * by. Zero for almost every season - the origin is *defined*
                 * as the corner the canvas starts on - so this is not
                 * something an admin normally sets.
                 *
                 * It exists because "the corner is at zero" is the state
                 * almost every season is in, which makes code that wrongly
                 * assumes it work almost always. That is exactly how a real
                 * bug hid: the client read a missing canvas as a canvas at the
                 * origin, and nobody could see it until a season had moved. A
                 * dev season that starts somewhere else makes that class of
                 * mistake fail on the first run instead of the first
                 * expansion.
                 *
                 * Bounded by the per-axis size limit rather than by what the
                 * coordinate space can pack, which is eight times larger: a
                 * canvas starting further from the origin than it could ever
                 * be wide is a typo, not a season. */
                minX: { type: "integer", minimum: -4096, maximum: 4096 },
                minY: { type: "integer", minimum: -4096, maximum: 4096 },
                tagsEnabled: { type: "boolean" },
                modes: {
                    type: "array",
                    maxItems: config.modes.maxPerGame,
                    items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["id"],
                        properties: {
                            id: { type: "string", minLength: 1, maxLength: 32 },
                            /* Left open here and validated in the handler
                             * against the mode's own schema. AJV is configured
                             * to *strip* unknown properties, so declaring the
                             * shape at this level would silently discard every
                             * setting rather than refuse a bad one. */
                            config: { type: "object" },
                        },
                    },
                },
                // Epoch ms, matching how every other timestamp crosses the API.
                startsAt: {
                    type: "integer",
                    minimum: 0,
                    maximum: MAX_TIMESTAMP,
                },
                /* `nullable`, not `oneOf: [integer, null]`. Fastify's AJV
                 * coerces types, and null coerces to 0 - which satisfies the
                 * integer branch as well as the null one, so *both* matched
                 * and oneOf refused the value for matching more than one. An
                 * open-ended season could not be scheduled at all. */
                endsAt: {
                    type: "integer",
                    minimum: 0,
                    maximum: MAX_TIMESTAMP,
                    nullable: true,
                },
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { startsAt, endsAt, modes, ...rest } = request.body;

        assertNotPast(startsAt);

        if (endsAt != null && endsAt <= startsAt)
            throw new InvalidScheduleError("endsAt must be after startsAt");

        const width = rest.width ?? config.game.width;
        const height = rest.height ?? config.game.height;

        if (width * height > MAX_CANVAS_AREA)
            throw new CanvasTooLargeError(MAX_CANVAS_AREA);

        const resolved = modes ? resolveModeConfigs(modes) : [];

        /* A mode can need the season to be a particular size, and this is the
         * only moment the size is still free to be anything. */
        const mismatch = checkSeasonSize(
            resolved,
            rest.width ?? config.game.width,
            rest.height ?? config.game.height,
        );
        if (mismatch) throw new InvalidGameStateError(mismatch);

        const game = await request.server.games.schedule({
            ...rest,
            /* Validated here rather than by the route schema: each mode has
             * its own config schema, and only the registry knows which. */
            modes: resolved,
            startsAt: new Date(startsAt),
            endsAt: endsAt != null ? new Date(endsAt) : null,
        });

        return response.code(201).send(serializeGame(game));
    },
};
