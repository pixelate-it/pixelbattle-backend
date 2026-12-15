import type { FastifyInstance } from "fastify";
import { configuredProviders } from "../providers";
import { callbackRoute } from "./login/callback.route";
import { refreshToken } from "./refresh.route";
import { logout } from "./logout.route";

export async function authRoutes(app: FastifyInstance) {
    for (const provider of configuredProviders())
        app.route(callbackRoute(provider));

    app.route(refreshToken);
    app.route(logout);
}
