import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { NotEnoughPrivilegesError } from "../errors";
import { NotAllowedError } from "@modules/bans/errors";
import { EntityNotFoundError } from "@core/errors/api";
import { UserRole } from "../entity";
import { notifyRoleChange } from "../notify";
import { serializeProfile } from "./serialize";

/** Every grantable role - the reserved gap between `User` and `Academy` excluded. */
const GRANTABLE_ROLES = [
    UserRole.User,
    UserRole.Academy,
    UserRole.Moderator,
    UserRole.Admin,
];

export const patchRole: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    {
        Params: { id: string };
        Body: { role: UserRole };
    }
> = {
    method: "PATCH",
    url: "/:id/role",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    type: "string",
                    minLength: 16,
                    maxLength: 20,
                    pattern: "^[1-9][0-9]*$",
                },
            },
        },
        body: {
            type: "object",
            required: ["role"],
            additionalProperties: false,
            properties: {
                // AJV's enum is what keeps the reserved gap between User and
                // Academy (see UserRole) from ever reaching the database -
                // there is nothing those values mean, only a range they were
                // never assigned out of.
                role: { type: "integer", enum: GRANTABLE_ROLES },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "10s",
        },
    },
    async handler(request, response) {
        // Admin-only, not Moderator+: this is the route that decides who
        // else gets to be a Moderator or an Admin, so it can't be gated at a
        // rank that would let a Moderator hand out its own rank or higher.
        if (request.user!.role < UserRole.Admin)
            throw new NotEnoughPrivilegesError(UserRole.Admin);

        const id = BigInt(request.params.id);

        // Not the ban/rollback "no acting on your equals or superiors" rule -
        // there is no rank above Admin for that to bite on. This is instead
        // the footgun those routes don't have: an Admin locking themselves
        // out of admin-only routes by demoting their own account.
        if (id === request.user!.id) throw new NotAllowedError(request.params.id);

        const { role } = request.body;

        const target = await request.server.repository.users.findById(id);
        if (!target) throw new EntityNotFoundError("user");

        if (target.role === role) {
            return response
                .code(200)
                .send(await serializeProfile(request.server, target, false));
        }

        const updated = await request.server.repository.users.updateOne(
            { id },
            { role },
        );
        if (!updated) throw new EntityNotFoundError("user");

        notifyRoleChange(id, role);

        return response
            .code(200)
            .send(await serializeProfile(request.server, updated, false));
    },
};
