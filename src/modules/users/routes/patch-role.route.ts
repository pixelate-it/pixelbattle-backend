import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { NotEnoughPrivilegesError } from "../errors";
import { NotAllowedError } from "@modules/bans/errors";
import { EntityNotFoundError } from "@core/errors/api";
import { UserRole } from "../entity";
import { notifyRoleChange } from "../notify";
import { serializeProfile } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { SerialQueue } from "@utils";

// See the handler.
const roleChanges = new SerialQueue();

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
                id: SNOWFLAKE_PARAM,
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
    config: { rateLimit: limit("staff") },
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
        if (id === request.user!.id)
            throw new NotAllowedError(request.params.id);

        const { role } = request.body;
        const { users } = request.server.repository;
        const caller = request.user!.id;

        /* One role change at a time, with the caller's own role read again
         * inside the turn. `request.user` was read by `bindUser` before any of
         * this, so two Admins demoting each other at the same moment each
         * passed as an Admin, both writes landed, and nobody was left who
         * could undo it short of editing the database. Serialised in memory
         * because there is one process; the re-read sees the other change,
         * since every write goes through the same repository cache. */
        const outcome = await roleChanges.run(async () => {
            const self = await users.findById(caller);
            if (!self || self.role < UserRole.Admin)
                throw new NotEnoughPrivilegesError(UserRole.Admin);

            const target = await users.findById(id);
            if (!target) throw new EntityNotFoundError("user");

            if (target.role === role) return { user: target, changed: false };

            const updated = await users.updateOne({ id }, { role });
            if (!updated) throw new EntityNotFoundError("user");

            return { user: updated, changed: true };
        });

        if (!outcome.changed) {
            return response.code(200).send(
                // An Admin's request - staff may see a ban.
                await serializeProfile(
                    request.server,
                    outcome.user,
                    false,
                    true,
                ),
            );
        }

        const updated = outcome.user;

        notifyRoleChange(id, role);

        return response
            .code(200)
            .send(await serializeProfile(request.server, updated, false, true));
    },
};
