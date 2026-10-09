import fp from "fastify-plugin";
import { NotAuthorizedError } from "@modules/auth/errors";
import { TokenBannedError } from "@modules/users/errors";

export const authRequired = fp(
    async function authRequired(app) {
        app.addHook("preHandler", async (request) => {
            /* A banned player is not signed out, and a 401 says they are: the
             * client answers it by refreshing a token that is perfectly good,
             * retrying, getting the same 401 and giving up - with the player
             * told their session expired rather than that they are banned. */
            if (!request.user && request.banned) throw new TokenBannedError();
            if (!request.user) throw new NotAuthorizedError();
        });
    },
    {
        name: "authRequired",
        dependencies: ["plugins", "repository", "bindUser"],
    },
);
