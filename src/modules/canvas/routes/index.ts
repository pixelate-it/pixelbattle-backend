import type { FastifyInstance } from "fastify";
import { getAll } from "./get-image.route";
import { getOne } from "./get-one.route";
//import { getTags } from "./get-tags.route";

export async function canvasRoutes(app: FastifyInstance) {
    app.route(getAll);
    app.route(getOne);
    //app.route(getTags);
}
