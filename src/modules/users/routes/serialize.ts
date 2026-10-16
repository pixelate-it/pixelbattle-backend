import type { FastifyInstance } from "fastify";
import { pickBy } from "es-toolkit";
// Leaf import - the users module must not depend on the whole tags barrel.
import { serializeTagRef } from "@modules/tags";
import type { MongoUser } from "../entity";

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
 * - `banned` is the id of the ban the player is under. Sent to everyone, it
 *   made every ban public - and `GET /bans/:id`'s 404 for somebody else's ban
 *   pointless, since the profile had already said it. Only the player and
 *   staff (Academy+, who triage the flagged list) see it, which is exactly
 *   who the client shows it to.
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
    /** Whether the recipient may know the user is banned - self or staff. */
    canSeeBan: boolean = isSelf,
) {
    // Null when the tag was disbanded out from under the membership.
    const [tag, connections] = await Promise.all([
        user.tag ? app.repository.tags.findById(user.tag) : null,
        app.repository.users.findConnections(user.id),
    ]);

    return {
        ...user,
        banned: canSeeBan ? user.banned : null,
        tag: tag ? serializeTagRef(tag) : null,
        connections: pickBy(
            connections,
            (value) => !!value && (isSelf || value.visible),
        ),
    };
}
