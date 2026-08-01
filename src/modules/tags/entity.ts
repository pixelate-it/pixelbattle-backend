/** How someone joins a tag. */
export enum TagJoinMode {
    /** Anyone may join instantly. */
    Public = 0,
    /** Joining files a request the owner accepts or rejects. */
    Request = 1,
}

/**
 * No `createdAt` here or on `MongoTagRequest`: `_id` is a snowflake minted at
 * insert time, so `createdAt(_id)` from `@utils` already is it. Listings sort
 * by `_id` for the same reason. The fields below are the ones nothing derives.
 */
export interface MongoTag {
    _id: bigint;
    name: string;

    /** The account that founded it. Historical - never changes. */
    creator: bigint;

    /**
     * Who administers it now. Diverges from `creator` after a transfer, which
     * is why both are kept.
     */
    owner: bigint;

    joinMode: TagJoinMode;

    /** "#RRGGBB" for tinting the tag in the UI, or null for the default. */
    color: string | null;

    /**
     * Cached member count.
     *
     * `MongoUser.tag` is the source of truth; this exists so listing N tags
     * does not mean N `countDocuments` round-trips. It is maintained with
     * `$inc` and therefore **advisory** - a crash between the membership write
     * and the increment leaves it stale. The single-tag route recomputes and
     * self-heals it, and nothing may authorize on it.
     */
    memberCount: number;

    /**
     * Set when the tag is disbanded, which frees its name for reuse.
     *
     * A soft delete because tag ids are referenced permanently elsewhere - by
     * every pixel on the canvas, by every `.mltn` recording on disk, and by
     * season stats. Hard-deleting the document would make historical pixels
     * report no tag at all.
     */
    disbandedAt: Date | null;
}

export enum TagRequestStatus {
    Pending = 0,
    Accepted = 1,
    Rejected = 2,
    /** The tag was disbanded before the owner got to it. */
    Cancelled = 3,
}

/** A pending application to join a `TagJoinMode.Request` tag. */
export interface MongoTagRequest {
    _id: bigint;
    tag: bigint;
    user: bigint;
    status: TagRequestStatus;
    resolvedAt: Date | null;
    resolvedBy: bigint | null;
}
