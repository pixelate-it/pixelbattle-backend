import type { FastifyInstance } from "fastify";
import { authRequired, bindUser, minUserRole } from "@core/hooks";
import { UserRole } from "@modules/users";
import { season } from "./season.route";
import { user } from "./user.route";
import { leaderboard } from "./leaderboard.route";
import { heatmap } from "./heatmap.route";
import { flagged } from "./flagged.route";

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

    /* Academy+: read-only triage over the bot-detection signals, not a
     * moderation action - see flagged.route.ts's own doc comment for why
     * this sits below Moderator, unlike every other gated route here. */
    await app.register(async (app) => {
        await app.register(bindUser);
        await app.register(authRequired);
        await app.register(minUserRole, { minRole: UserRole.Academy });

        app.route(flagged);
    });
}

export * from "./serialize";
