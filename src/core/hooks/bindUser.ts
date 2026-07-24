import fp from "fastify-plugin";
import type { MongoUser } from "@modules/users";

type jwt = {
    sub: string;
    sid: string;
};

declare module "fastify" {
    interface FastifyRequest {
        user: MongoUser | null;
        auth: jwt;
    }
}

export const bindUser = fp(
    async function bindUser(app) {
        app.decorateRequest("user", null);

        app.addHook("preHandler", async (request) => {
            try {
                const payload = await request.jwtVerify<jwt>();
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
        dependencies: ["plugins", "repository"],
    },
);
