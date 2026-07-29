import type { FastifyInstance } from "fastify";
// Leaf import - the users module must not depend on the whole tags barrel.
import { serializeTagRef } from "@modules/tags/routes/serialize";
import type { AuthInfo, MongoUser } from "../entity";
import type { PossibleConnectionData } from "./types";

/**
 * The one shape a user profile is ever sent in.
 *
 * Shared rather than written per route, because a raw `MongoUser` is wrong in
 * two ways that are easy to miss when a handler simply sends what it just
 * wrote:
 *
 * - `tag` is a snowflake on the document, and every client wants a name. Sent
 *   raw it renders as "#561314983387701248", or - since the client types the
 *   field as an object - as a bare "#" with nothing after it.
 * - `connections` holds entries the owner marked private. They may only leave
 *   the server for the owner themselves.
 *
 * `PATCH /users/:id` used to send the document straight through and got both
 * wrong: a moderator clearing someone's avatar blanked the tag chip in their
 * own view and received connections that user had hidden.
 */
export async function serializeProfile(
    app: FastifyInstance,
    user: MongoUser,
    /** Whether the recipient is the user themselves. */
    isSelf: boolean,
) {
    // Null when the tag was disbanded out from under the membership.
    const tag = user.tag ? await app.repository.tags.findById(user.tag) : null;

    return {
        ...user,
        tag: tag ? serializeTagRef(tag) : null,
        connections: Object.fromEntries(
            Object.entries<PossibleConnectionData>(
                user.connections as unknown as Record<
                    keyof AuthInfo,
                    PossibleConnectionData
                >,
            ).filter(([_, value]) => value && (isSelf || value.visible)),
        ),
    };
}
