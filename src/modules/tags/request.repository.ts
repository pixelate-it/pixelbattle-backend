import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";
import { snowflake } from "@utils";
import { TagRequestStatus } from "./entity";

export class TagRequestRepository extends BaseRepository<
    Database,
    "tag_requests",
    "id"
> {
    protected constructor(db: Kysely<Database>) {
        /* Only the primary key. Neither `tag` nor `user` is unique per row,
         * and BaseRepository's secondary keys store a single pointer each -
         * see BanRepository's note about `player`. */
        super(db, "tag_requests", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new TagRequestRepository(db);
    }

    async create(tag: bigint, user: bigint) {
        return this.insertOne({
            id: snowflake.generate(),
            tag,
            user,
            status: TagRequestStatus.Pending,
            resolvedAt: null,
            resolvedBy: null,
        });
    }

    async findPending(tag: bigint, limit = 25, skip = 0) {
        return this.findMany(
            { tag, status: TagRequestStatus.Pending },
            { orderBy: ["id", "asc"], limit, offset: skip },
        );
    }

    async countPending(tag: bigint) {
        return this.countDocuments({ tag, status: TagRequestStatus.Pending });
    }

    /** The applicant's own pending request for a tag, if any. */
    async findPendingFor(tag: bigint, user: bigint) {
        return this.findOne({ tag, user, status: TagRequestStatus.Pending });
    }

    /**
     * Moves a request out of Pending, but only if it still is.
     *
     * Conditional on purpose: two owners (or an owner and a tab left open)
     * resolving the same request must not both succeed. A null return means
     * someone got there first, which the route turns into a 409.
     *
     * `tag` is required in the filter, not just implied by the caller having
     * loaded the right row first: `id` alone names a request, not a request
     * *of this tag* - without it, an owner who knows (or guesses) another
     * tag's pending request id could resolve it and have the accept path
     * join that applicant into their own tag instead.
     */
    async resolve(
        tag: bigint,
        id: bigint,
        status: TagRequestStatus,
        resolvedBy: bigint | null,
    ) {
        return this.updateOne(
            { id, tag, status: TagRequestStatus.Pending },
            { status, resolvedAt: new Date(), resolvedBy },
        );
    }

    /** Cancels everything still outstanding for a tag, on disband. */
    async cancelAllFor(tag: bigint) {
        const filter = { tag, status: TagRequestStatus.Pending };

        // Read first: the cache is evicted by document, not by filter.
        const pending = await this.findMany(filter);

        return this.updateMany(
            filter,
            {
                status: TagRequestStatus.Cancelled,
                resolvedAt: new Date(),
                resolvedBy: null,
            },
            pending,
        );
    }
}
