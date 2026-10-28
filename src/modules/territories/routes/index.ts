import type { FastifyInstance } from "fastify";
import { getTerritories } from "./get.route";
import { season } from "./season.route";
import { campaign } from "./campaign.route";

export async function territoryRoutes(app: FastifyInstance) {
    // All public: the map and the standings are the same for everybody.
    app.route(getTerritories);
    app.route(season);
    app.route(campaign);
}
