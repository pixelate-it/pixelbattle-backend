import fp from "fastify-plugin";
import { NotAuthorizedError } from "@modules/auth/errors";

export const authRequired = fp(
    async function authRequired(app) {
        app.addHook("preHandler", async (request) => {
            if (!request.user) throw new NotAuthorizedError();
        });
    },
    {
        name: "authRequired",
        dependencies: ["plugins", "repository", "bindUser"],
    },
);
