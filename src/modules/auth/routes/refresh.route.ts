import { NotAuthorizedError } from "../errors";
import type { RouteOptions } from "fastify";
import { accessTokenParameters, refreshTokenParameters } from "../constants";

export const refreshToken: RouteOptions = {
    method: "POST",
    url: "/refresh",
    schema: {},
    config: {
        /* Per IP, and an IP is a household rather than a device: everything
         * behind one NAT - a phone, a desktop, a second browser - draws on
         * the same budget, and they refresh together whenever the connection
         * drops for all of them at once. Three in five seconds was inside
         * what a single wake-up costs (a page bootstrap and a socket
         * reconnect fire one each), so an ordinary household spent it on
         * nothing unusual and got a 429 - which the client could only read as
         * its session being over, and logged the player out for it.
         *
         * A minute-long window is what makes the two sides of that different:
         * a burst is absorbed, while a client stuck in a refresh loop is
         * still stopped well short of hammering the route. The request is
         * cheap either way - one indexed lookup and a signature - and it
         * refuses anything without a live refresh token, so this bounds
         * noise, not abuse. */
        rateLimit: {
            max: 30,
            timeWindow: "1m",
        },
    },
    async handler(request, response) {
        const token = request.cookies.refresh_token;
        if (!token) throw new NotAuthorizedError();

        const session =
            await request.server.repository.sessions.findByToken(token);
        if (!session) throw new NotAuthorizedError();

        await request.server.repository.sessions.updateActivity(session.id);

        const accessToken = request.server.jwt.sign(
            { sub: session.userId.toString(), sid: session.id.toString() },
            { expiresIn: "15m" },
        );

        return response
            .cookie("access_token", accessToken, accessTokenParameters)
            .cookie("refresh_token", token, refreshTokenParameters)
            .code(204)
            .send();
    },
};
