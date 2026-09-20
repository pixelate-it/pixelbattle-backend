import type { RouteOptions } from "fastify";
import { onlineCount } from "@core/websocket";
import { serializeGame } from "./serialize";
import { limit } from "@core/rate-limit";

export const get: RouteOptions = {
    method: "GET",
    url: "/",
    config: { rateLimit: limit("cached") },
    handler(request, response) {
        return response.code(200).send({
            ...serializeGame(request.server.game),
            /* Signed-in players, matching what the WebSocket broadcasts on
             * every connect and disconnect. Clients keep one `online` field,
             * so the two sources have to agree - serving a different figure
             * here made the number jump the first time a socket event
             * overwrote it. */
            online: onlineCount(),
        });
    },
};
