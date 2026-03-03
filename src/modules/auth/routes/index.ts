import type { FastifyInstance } from "fastify";
import { loginRoutes } from "./login";
import { refreshToken } from "./refresh.route";
import { logout } from "./logout.route";

export function authRoutes(app: FastifyInstance, _: unknown, done: () => void) {
    app.register(loginRoutes, { prefix: "/login" });

    app.route(refreshToken);
    app.route(logout);

    done();
}
