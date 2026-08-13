import fp from "fastify-plugin";
import { NotEnoughPrivilegesError } from "@modules/users/errors";
import type { UserRoleOptions } from "./types";

export const minUserRole = fp<UserRoleOptions>(
    async function minUserRole(app, options) {
        app.addHook("preHandler", async (request) => {
            if (options.minRole > request.user!.role)
                throw new NotEnoughPrivilegesError(options.minRole);
        });
    },
    {
        name: "minUserRole",
        dependencies: ["plugins", "repository", "bindUser", "authRequired"],
    },
);
