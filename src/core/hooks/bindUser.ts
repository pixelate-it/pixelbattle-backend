import fp from "fastify-plugin";

type jwt = {
    sub: string;
    sid: string;
};

declare module "fastify" {
    interface FastifyRequest {
        /* `user` is declared where @fastify/jwt takes it from - see the
         * FastifyJWT augmentation in core/app/plugins.ts. Declaring it here
         * too was a second, disagreeing definition of the same property.
         *
         * Null until a token actually verifies - @fastify/jwt decorates the
         * request (as `auth`, see the plugin's decoratorName) with null, and
         * the hook below swallows every verification failure, so a request
         * with no cookie, an expired one or a forged one arrives here with
         * this still null and `user` with it.
         *
         * Typed non-null once, which is how `request.auth.sid` came to be
         * written without a guard: a socket whose token had expired by the
         * time it connected then threw a TypeError out of the pixel handler
         * on every placement. */
        auth: jwt | null;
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
