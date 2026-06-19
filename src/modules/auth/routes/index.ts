import type { FastifyInstance } from "fastify";
import { loginRoutes } from "./login";
import { refreshToken } from "./refresh.route";
import { logout } from "./logout.route";

export async function authRoutes(app: FastifyInstance) {
    await app.register(loginRoutes, { prefix: "/login" });

    app.route(refreshToken);
    app.route(logout);
}
