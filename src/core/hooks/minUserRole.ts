import fp from "fastify-plugin";
import type { UserRole } from "@modules/users";
import { NotEnoughPrivilegesError } from "@core/errors/api";

interface UserRoleOptions {
    minRole: UserRole;
}

export const minUserRole = fp<UserRoleOptions>(
    async function minUserRole(app, options) {
        app.addHook("preHandler", async (request) => {
            if (options.minRole > request.user!.role)
                throw new NotEnoughPrivilegesError(options.minRole);
        });
    },
    {
        name: "minUserRole",
        dependencies: ["plugins", "repository", "bindUser", "authRequired"]
    }
);
