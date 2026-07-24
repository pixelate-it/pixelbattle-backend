import type { RouteOptions } from "fastify";
import { version } from "../../../../package.json";

export const root: RouteOptions = {
    method: "GET",
    url: "/",
    handler: (request, response) =>
        response
            .code(200)
            .type("text/plain; charset=utf-8")
            .send(
                `PixelBattle Backend v${version} works! Good time for chill :D`,
            ),
};
