import type { FastifyInstance } from "fastify";
import { bindUser } from "@core/hooks";
import { season } from "./season.route";
import { user } from "./user.route";
import { leaderboard } from "./leaderboard.route";
import { heatmap } from "./heatmap.route";

export async function statsRoutes(app: FastifyInstance) {
    /* All public. bindUser only so GET /stats/users/me can resolve "me" -
     * nothing here requires being signed in. */
    await app.register(async (app) => {
        await app.register(bindUser);

        app.route(season);
        app.route(user);
        app.route(leaderboard);
        app.route(heatmap);
    });
}

export * from "./serialize";
