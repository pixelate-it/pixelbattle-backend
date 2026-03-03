import type { FastifyInstance } from "fastify";
import { loginRoutes } from "./login";
import { refreshToken } from "./refresh";
import { logout } from "./logout";

export function authRoutes(app: FastifyInstance, _: unknown, done: () => void) {
    app.register(loginRoutes, { prefix: "/login" });

    app.route(refreshToken);
    app.route(logout);

    done();
}
