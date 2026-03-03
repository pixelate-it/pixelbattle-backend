import fp from "fastify-plugin";
import { Long } from "mongodb";
import type { MongoUser } from "@models";

declare module "fastify" {
    interface FastifyRequest {
        user: MongoUser | null;
    }
}

export const bindUser = fp(async function bindUser(app) {
    app.decorateRequest("user", null);

    app.addHook("preHandler", async (request) => {
        const { access_token } = request.cookies;

        if (!access_token) return;

        try {
            const payload = await request.jwtVerify<{
                sub: Long;
            }>();
            const id = Long.fromValue(payload.sub).toBigInt();

            const user = await request.server.repository.users.findById(id);

            if (!user) return;

            request.user = user;
        } catch (e) {
            return;
        }
    });
});
