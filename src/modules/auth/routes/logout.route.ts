import type { RouteOptions } from "fastify";
import { accessTokenParameters, refreshTokenParameters } from "../constants";

export const logout: RouteOptions = {
    method: "POST",
    url: "/logout",
    async handler(request, response) {
        const token = request.cookies.refresh_token;

        if (token) {
            await request.server.repository.sessions.deleteByToken(token);
        }

        return response
            .clearCookie("access_token", accessTokenParameters)
            .clearCookie("refresh_token", refreshTokenParameters)
            .code(200)
            .send();
    },
};
