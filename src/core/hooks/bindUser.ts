import fp from "fastify-plugin";
import type { MongoUser } from "@modules/users";

declare module "fastify" {
    interface FastifyRequest {
        user: MongoUser | null;
    }
}

export const bindUser = fp(
    async function bindUser(app) {
        app.decorateRequest("user", null);

        app.addHook("preHandler", async (request) => {
            const { access_token } = request.cookies;

            if (!access_token) return;

            try {
                const payload = await request.server.jwt.verify<{
                    sub: string;
                }>(access_token);
                const id = BigInt(payload.sub);

                const user = await request.server.repository.users.findById(id);

                if (!user) return;

                request.user = user;
            } catch (e) {
                return;
            }
        });
    },
    {
        name: "bindUser",
        dependencies: ["plugins", "repository"]
    }
);
