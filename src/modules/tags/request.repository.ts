import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import { snowflake } from "@utils";
import { TagRequestStatus, type MongoTagRequest } from "./entity";

export class TagRequestRepository extends BaseRepository<MongoTagRequest> {
    protected constructor(collection: Collection<MongoTagRequest>) {
        /* Only the primary key. Neither `tag` nor `user` is unique per
         * document, and BaseRepository's secondary keys store a single pointer
         * each - see BanRepository's note about `player`. */
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoTagRequest>) {
        await collection.createIndexes([
            // The owner's queue.
            { key: { tag: 1, status: 1, createdAt: 1 } },
            // "have I applied anywhere?"
            { key: { user: 1, status: 1 } },
            /* One *pending* request per pair. Partial rather than plain unique
             * so a rejected applicant can apply again later. */
            {
                key: { tag: 1, user: 1 },
                name: "tag_1_user_1_pending",
                unique: true,
                partialFilterExpression: {
                    status: TagRequestStatus.Pending,
                },
            },
        ]);

        return new TagRequestRepository(collection);
    }

    async create(tag: bigint, user: bigint) {
        return this.insertOne({
            _id: snowflake.generate(),
            tag,
            user,
            status: TagRequestStatus.Pending,
            createdAt: new Date(),
            resolvedAt: null,
            resolvedBy: null,
        });
    }

    async findPending(tag: bigint, limit = 25, skip = 0) {
        return this.collection
            .find({ tag, status: TagRequestStatus.Pending })
            .sort({ createdAt: 1 })
            .skip(skip)
            .limit(limit)
            .toArray();
    }

    async countPending(tag: bigint) {
        return this.collection.countDocuments({
            tag,
            status: TagRequestStatus.Pending,
        });
    }

    /** The applicant's own pending request for a tag, if any. */
    async findPendingFor(tag: bigint, user: bigint) {
        return this.collection.findOne({
            tag,
            user,
            status: TagRequestStatus.Pending,
        });
    }

    /**
     * Moves a request out of Pending, but only if it still is.
     *
     * Conditional on purpose: two owners (or an owner and a tab left open)
     * resolving the same request must not both succeed. A null return means
     * someone got there first, which the route turns into a 409.
     */
    async resolve(
        _id: bigint,
        status: TagRequestStatus,
        resolvedBy: bigint | null,
    ) {
        return this.updateOne(
            { _id, status: TagRequestStatus.Pending } as object,
            {
                $set: { status, resolvedAt: new Date(), resolvedBy },
            } as object,
        );
    }

    /** Cancels everything still outstanding for a tag, on disband. */
    async cancelAllFor(tag: bigint) {
        const filter = { tag, status: TagRequestStatus.Pending };

        // Read first: the cache is evicted by document, not by filter.
        const pending = await this.collection.find(filter).toArray();

        const { modifiedCount } = await this.collection.updateMany(filter, {
            $set: {
                status: TagRequestStatus.Cancelled,
                resolvedAt: new Date(),
                resolvedBy: null,
            },
        });

        // updateMany goes straight to the driver, so nothing else would.
        this.invalidate(pending);

        return modifiedCount;
    }
}
