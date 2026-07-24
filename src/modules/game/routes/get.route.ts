import type { RouteOptions } from "fastify";
import { clients } from "@core/app";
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
            timeWindow: "1s",
        },
    },
    handler(request, response) {
        const {
            game: { _id, name, cooldown, ended, ...canvas },
        } = request.server;

        const game: GameRoute = {
            _id,
            name,
            cooldown,
            ended,
            canvas,
            online: clients.auth.size,
        };

        return response.code(200).send(game);
    },
};
