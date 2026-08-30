import { BaseRepository, escapeLike } from "@core/database";
import type { Database } from "@core/database/schema";
import { sql, type Kysely } from "kysely";
import { snowflake } from "@utils";
import { TagJoinMode, type MongoTag } from "./entity";

/* Biggest first, oldest breaking the tie - shared by the listing and the
 * search so a tag does not jump around depending on how it was reached.
 *
 * `id` is the age: a snowflake sorts by the millisecond it was minted, so
 * this is the order a stored `createdAt` would have given, off the primary
 * key instead of a third index leg. Two tags founded in the same millisecond
 * break by worker and sequence, which is arbitrary - but so is any tie-break
 * there.
 */
const LIST_ORDER: [keyof MongoTag & string, "asc" | "desc"][] = [
    ["memberCount", "desc"],
    ["id", "asc"],
];

export class TagRepository extends BaseRepository<Database, "tags", "id"> {
    protected constructor(db: Kysely<Database>) {
        /* Deliberately no "name" secondary cache key - names are matched
         * case-insensitively, so "Bob" and "bob" are the same row yet would
         * occupy two cache pointers, and a rename would evict only the
         * exact-cased one. Same reasoning as BanRepository's note about
         * `player`. findByName queries directly. */
        super(db, "tags", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new TagRepository(db);
    }

    /**
     * A live tag by name, matched without regard to case.
     *
     * `lower(name)` rather than `ilike` - this is the same comparison
     * `tags_name_live_uidx` is built on, so it can actually use that index.
     */
    async findByName(name: string) {
        return this.findOne((eb) =>
            eb.and([
                eb(sql`lower(name)`, "=", name.toLowerCase()),
                eb("disbandedAt", "is", null),
            ]),
        );
    }

    /**
     * Whatever tag holds this name, dissolved or not.
     *
     * `findByName` is about reaching a tag; this is about whether a name may
     * be taken, and a disbanded tag still has a claim on its own. The row
     * keeps the name so the pixels painted under it keep resolving to it -
     * so a second tag wearing the same name puts two of them on one
     * leaderboard, indistinguishable except for which one has a page.
     */
    async findNameHolder(name: string) {
        return this.findOne((eb) =>
            eb(sql`lower(name)`, "=", name.toLowerCase()),
        );
    }

    /** A tag by id, or null if it never existed or has been disbanded. */
    async findLive(id: bigint) {
        const tag = await this.findById(id);

        return tag && tag.disbandedAt === null ? tag : null;
    }

    /** The live tag this user administers, if any. */
    async findOwnedBy(owner: bigint) {
        return this.findOne({ owner, disbandedAt: null });
    }

    /**
     * When this user last dissolved a tag they owned, if ever.
     *
     * Keyed on `owner` rather than `creator`: dissolving something handed to
     * you is the same act, and charging the original founder for it would let
     * anyone saddle a stranger with the cooldown by transferring a tag to them.
     */
    async lastDisbandedBy(owner: bigint): Promise<Date | null> {
        const [tag] = await this.findMany(
            (eb) =>
                eb.and([
                    eb("owner", "=", owner),
                    eb("disbandedAt", "is not", null),
                ]),
            { orderBy: ["disbandedAt", "desc"], limit: 1 },
        );

        return tag?.disbandedAt ?? null;
    }

    async create(data: {
        name: string;
        creator: bigint;
        joinMode: TagJoinMode;
        color: string | null;
    }) {
        return this.insertOne({
            id: snowflake.generate(),
            name: data.name,
            creator: data.creator,
            owner: data.creator,
            joinMode: data.joinMode,
            color: data.color,
            // The founder is its first member, joined in the same flow.
            memberCount: 1,
            disbandedAt: null,
        });
    }

    /** Live tags, biggest first. */
    async list(limit = 25, skip = 0) {
        return this.findMany(
            { disbandedAt: null },
            { orderBy: LIST_ORDER, limit, offset: skip },
        );
    }

    /**
     * Live tags whose name contains `query`, biggest first.
     *
     * This is the only way to reach a tag that holds no canvas: the sidebar
     * leaderboard is built from pixel counts, so a newly founded tag never
     * appears in it.
     *
     * Substring rather than prefix: the point of searching is to reach a tag
     * you half-remember, and at twelve characters a substring match is not
     * meaningfully noisier than a prefix one. The scan this costs is fine at
     * this scale; if it ever stops being fine, the fix is a denormalised
     * lowercased name column, not an index - `ilike '%...%'` can't use one
     * regardless of collation.
     */
    async search(query: string, limit = 25, skip = 0) {
        const pattern = `%${escapeLike(query)}%`;

        return this.findMany(
            (eb) =>
                eb.and([
                    eb("name", "ilike", pattern),
                    eb("disbandedAt", "is", null),
                ]),
            { orderBy: LIST_ORDER, limit, offset: skip },
        );
    }

    /**
     * Adjusts the cached member count.
     *
     * Always called *after* the membership write it accounts for: a crash in
     * between then leaves the count too high, which is cosmetic and self-heals
     * on the next detail read. The other order can leave a member in a tag
     * whose count says zero, which reads as corruption.
     */
    async bumpMembers(id: bigint, by: number) {
        const result = await this.db
            .updateTable("tags")
            .set((eb) => ({ memberCount: eb("memberCount", "+", by) }))
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();

        if (!result) return null;

        /* Same eviction `updateOne` does before it lands its own write -
         * bypassing that method here (an atomic increment isn't expressible
         * through its flat `Updateable` shape) must not also mean bypassing
         * what it does for the cache. A no-op today: this table declares no
         * secondary cache keys, so there's nothing evictCache's secondary-key
         * loop actually touches - but that stops being true the day one is
         * added, and this is what keeps that day from being a silent-staleness
         * bug instead of a no-op becoming load-bearing. */
        const seq = this.nextSeq();
        const cachedOld = this.cache.get(`id:${id}`);
        if (cachedOld && typeof cachedOld === "object") {
            this.evictCache(cachedOld as typeof result, seq);
        }

        return this.saveToCache(result, seq);
    }

    /** Overwrites the cached count with a freshly measured one. */
    async syncMembers(id: bigint, memberCount: number) {
        return this.updateOne({ id }, { memberCount });
    }
}
