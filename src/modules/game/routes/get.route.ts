import type { RouteOptions } from "fastify";
import type { MongoGame } from "../entity";

interface GameRoute extends Omit<MongoGame, "width" | "height"> {
    canvas: {
        width: number;
        height: number;
    };
    online: number;
}

export const get: RouteOptions = {
    method: "GET",
    url: "/",
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s"
        }
    },
    handler(request, response) {
        const {
            game: { _id, name, cooldown, ended, ...canvas },
            websocketServer
        } = request.server;

        const game: GameRoute = {
            _id,
            name,
            cooldown,
            ended,
            canvas,
            online: websocketServer.clients.size
        };

        return response.code(200).send(game);
    }
};
