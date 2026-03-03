import { NotAuthorizedError } from "@core/errors/api";
import type { RouteOptions } from "fastify";
import { accessTokenParameters, refreshTokenParameters } from "../constants";

export const refreshToken: RouteOptions = {
    method: "POST",
    url: "/refresh",
    schema: {},
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "5s"
        }
    },
    async handler(request, response) {
        const token = request.cookies.refresh_token;
        if (!token) throw new NotAuthorizedError();

        console.log(token);
        const session =
            await request.server.repository.sessions.findByToken(token);
        console.log(session);
        if (!session) throw new NotAuthorizedError();

        await request.server.repository.sessions.updateActivity(session._id);

        const accessToken = request.server.jwt.sign(
            { sub: session.userId, sid: session._id.toString() },
            { expiresIn: "15m" }
        );

        return response
            .cookie("access_token", accessToken, accessTokenParameters)
            .cookie("refresh_token", token, refreshTokenParameters)
            .code(200)
            .send();
    }
};
