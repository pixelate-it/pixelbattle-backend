import type { MongoUser } from "@modules/users/entity";
import { createdAt } from "@utils";
import type { MongoTag, MongoTagRequest } from "../entity";

export type OwnerRef = Pick<
    MongoUser,
    "_id" | "username" | "role" | "avatar"
> | null;

/**
 * Shared response shape for a tag.
 *
 * Hand-picked rather than passing the document through, the way
 * `serializeGame` is - `disbandedAt` is internal bookkeeping, and anything
 * embedding a tag (the pixel-info lookup, for one) must not start leaking
 * fields simply because the entity grew them.
 *
 * Dates and bigints are left as-is; the preSerialization hook rewrites `_id`
 * to `id` and Dates to epoch ms.
 */
export function serializeTag(
    tag: MongoTag,
    extra: {
        pendingRequests?: number;
        ownerUser?: OwnerRef;
        requested?: boolean;
    } = {},
) {
    return {
        _id: tag._id,
        name: tag.name,
        creator: tag.creator,
        owner: tag.owner,
        /* Embedded so the tag view can show who runs it - avatar and all -
         * without a second round-trip just to turn an id into a face. */
        ownerUser: extra.ownerUser
            ? {
                  _id: extra.ownerUser._id,
                  username: extra.ownerUser.username,
                  role: extra.ownerUser.role,
                  avatar: extra.ownerUser.avatar,
              }
            : undefined,
        joinMode: tag.joinMode,
        color: tag.color,
        memberCount: tag.memberCount,
        /* Derived, not stored - the wire format is unchanged either way, since
         * the preSerialization hook renders any Date as epoch ms. */
        createdAt: createdAt(tag._id),
        ...(extra.pendingRequests !== undefined
            ? { pendingRequests: extra.pendingRequests }
            : {}),
        /* Whether *this viewer* has an application outstanding, so the join
         * button can offer to withdraw it instead of filing a second one the
         * server would only refuse. Omitted rather than sent as `false` for a
         * signed-out reader: there is nobody for it to be about. */
        ...(extra.requested !== undefined
            ? { requested: extra.requested }
            : {}),
    };
}

/** The compact form embedded in other payloads. */
export function serializeTagRef(tag: MongoTag) {
    return { _id: tag._id, name: tag.name, color: tag.color };
}

export function serializeTagRequest(
    request: MongoTagRequest,
    user?: { _id: bigint; username: string } | null,
) {
    return {
        _id: request._id,
        tag: request.tag,
        status: request.status,
        createdAt: createdAt(request._id),
        user: user ? { _id: user._id, username: user.username } : null,
    };
}
