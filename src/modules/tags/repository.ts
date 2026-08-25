import { MongoBaseRepository } from "@core/database";
import { escapeRegExp } from "es-toolkit";
import type { Collection, IndexDescription } from "mongodb";
import { snowflake } from "@utils";
import { TagJoinMode, type MongoTag } from "./entity";

const NAME_INDEX = "name_1";

/** Mongo's duplicate-key error, raised by the unique index on `name`. */
export const DUPLICATE_KEY = 11000;

/**
 * Case-insensitive comparison, so "Void" cannot be founded alongside "void".
 *
 * **A collated index is only used by a query that declares the same
 * collation.** Without it a lookup silently matches nothing rather than
 * falling back to a case-sensitive one, so every name query passes this.
 */
export const NAME_COLLATION = { locale: "en", strength: 2 } as const;

/* Biggest first, oldest breaking the tie - shared by the listing and the
 * search so a tag does not jump around depending on how it was reached.
 *
 * `_id` is the age: a snowflake sorts by the millisecond it was minted, so
 * this is the order a stored `createdAt` would have given, off the primary key
 * instead of a third index leg. Two tags founded in the same millisecond break
 * by worker and sequence, which is arbitrary - but so is any tie-break there.
 */
const LIST_ORDER = { memberCount: -1, _id: 1 } as const;

/**
 * Matches live tags whose name contains `query`, ignoring case.
 *
 * Substring rather than prefix: the point of searching is to reach a tag you
 * half-remember, and at twelve characters a substring match is not meaningfully
 * noisier than a prefix one.
 *
 * `escapeRegExp` even though `SEARCH_SCHEMA` already restricts the term to
 * `[a-zA-Z0-9_-]`, none of which is a metacharacter. The escape is what keeps
 * this safe if that schema is ever loosened - a regex built straight out of
 * request input is exactly the thing that only looks fine until it isn't.
 */
export function nameSearchFilter(query: string) {
    return {
        name: { $regex: escapeRegExp(query), $options: "i" },
        disbandedAt: null,
    };
}

export class TagRepository extends MongoBaseRepository<MongoTag> {
    protected constructor(collection: Collection<MongoTag>) {
        /* Deliberately no "name" secondary cache key. It used to be one, but
         * names are matched case-insensitively now: "Bob" and "bob" are the
         * same document yet would occupy two cache pointers, and a rename would
         * evict only the exact-cased one - leaving the other resolving to a
         * stale document for the rest of its TTL. Same reasoning as
         * BanRepository's note about `player`. findByName queries directly. */
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoTag>) {
        /* The field was spelled "colour" until the codebase settled on the
         * American spelling. Renamed rather than read either way, so nothing
         * downstream has to know there were ever two. */
        await collection.updateMany(
            { colour: { $exists: true } } as object,
            {
                $rename: { colour: "color" },
            } as object,
        );

        /* `createdAt` was stored until it was noticed that every document's
         * `_id` already carries the same millisecond - see `createdAt` in
         * @utils. Dropped rather than left in place: a second copy of a value
         * nothing writes any more is a copy that quietly stops matching. */
        await collection.updateMany(
            { createdAt: { $exists: true } } as object,
            { $unset: { createdAt: "" } } as object,
        );

        await collection.createIndexes([
            { key: { owner: 1 } },
            { key: { memberCount: -1 } },
            // "when did this owner last dissolve one?" - see lastDisbandedBy.
            { key: { owner: 1, disbandedAt: -1 } },
        ]);

        /* Unique among *live* tags only. Not because a disband frees the name -
         * the routes refuse one a dissolved tag still holds, see
         * findNameHolder - but because a total index cannot be built over a
         * database that already contains such a pair, and this one has them
         * from before that rule existed. What the index is for is deciding the
         * race the routes cannot: two founders taking the same free name in the
         * same tick. Verified against MongoDB 7 that unique + collation +
         * partialFilterExpression coexist. */
        const name: IndexDescription = {
            key: { name: 1 },
            name: NAME_INDEX,
            unique: true,
            collation: NAME_COLLATION,
            partialFilterExpression: { disbandedAt: null },
        };

        /* Same drop-and-recreate dance as UserRepository.init: a collation or
         * partial-filter change is not an amendment Mongo accepts in place, and
         * an existing database may already hold names differing only by case,
         * which makes the unique build fail. Keep booting either way. */
        try {
            await collection.createIndexes([name]);
        } catch (err) {
            const code = (err as { code?: number }).code;

            // 85/86 are IndexOptionsConflict/IndexKeySpecsConflict.
            if (code !== 85 && code !== 86) throw err;

            await collection.dropIndex(NAME_INDEX);

            try {
                await collection.createIndexes([name]);
            } catch (retryErr) {
                console.error(
                    "tags.name left case-sensitive - resolve the duplicates " +
                        "below and restart to tighten it",
                    retryErr,
                );

                await collection.createIndexes([
                    { key: { name: 1 }, name: NAME_INDEX, unique: true },
                ]);
            }
        }

        const repository = new TagRepository(collection);
        await repository.migrate();

        return repository;
    }

    /**
     * Brings documents predating team membership up to the current shape.
     *
     * The old entity was `{ _id, name, creator }` and the module was never
     * mounted, so this is almost certainly a no-op - but a missing `owner`
     * would make the type lie about every document it returns.
     */
    private async migrate() {
        const legacy = await this.collection
            .find({ owner: { $exists: false } } as object)
            .toArray();

        for (const tag of legacy) {
            await this.collection.updateOne({ _id: tag._id }, {
                $set: {
                    // Whoever founded it administers it until they transfer.
                    owner: tag.creator,
                    joinMode: TagJoinMode.Public,
                    color: null,
                    memberCount: 0,
                    disbandedAt: null,
                },
            } as object);
        }

        return legacy.length;
    }

    /** A live tag by name, matched without regard to case. */
    async findByName(name: string) {
        return this.collection.findOne(
            { name, disbandedAt: null },
            { collation: NAME_COLLATION },
        );
    }

    /**
     * Whatever tag holds this name, dissolved or not.
     *
     * `findByName` is about reaching a tag; this is about whether a name may be
     * taken, and a disbanded tag still has a claim on its own. The document
     * keeps the name so the pixels painted under it keep resolving to it - so a
     * second tag wearing the same name puts two of them on one leaderboard,
     * indistinguishable except for which one has a page.
     */
    async findNameHolder(name: string) {
        return this.collection.findOne({ name }, { collation: NAME_COLLATION });
    }

    /** A tag by id, or null if it never existed or has been disbanded. */
    async findLive(_id: bigint) {
        const tag = await this.findById(_id);

        return tag && tag.disbandedAt === null ? tag : null;
    }

    /** The live tag this user administers, if any. */
    async findOwnedBy(owner: bigint) {
        return this.collection.findOne({ owner, disbandedAt: null });
    }

    /**
     * When this user last dissolved a tag they owned, if ever.
     *
     * Keyed on `owner` rather than `creator`: dissolving something handed to
     * you is the same act, and charging the original founder for it would let
     * anyone saddle a stranger with the cooldown by transferring a tag to them.
     */
    async lastDisbandedBy(owner: bigint): Promise<Date | null> {
        const [tag] = await this.collection
            .find({ owner, disbandedAt: { $ne: null } } as object)
            .sort({ disbandedAt: -1 })
            .limit(1)
            .toArray();

        return tag?.disbandedAt ?? null;
    }

    async create(data: {
        name: string;
        creator: bigint;
        joinMode: TagJoinMode;
        color: string | null;
    }) {
        return this.insertOne({
            _id: snowflake.generate(),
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
        return this.collection
            .find({ disbandedAt: null })
            .sort(LIST_ORDER)
            .skip(skip)
            .limit(limit)
            .toArray();
    }

    /**
     * Live tags whose name contains `query`, biggest first.
     *
     * This is the only way to reach a tag that holds no canvas: the sidebar
     * leaderboard is built from pixel counts, so a newly founded tag never
     * appears in it.
     *
     * Deliberately **not** collated. `$regex` compares with simple binary
     * semantics and cannot use the collated name index, so declaring
     * NAME_COLLATION here would buy nothing while implying the index is being
     * used - `$options: "i"` is what actually makes the match case-insensitive.
     * The scan that costs is fine at this scale; if it ever stops being fine,
     * the fix is a denormalised lowercased name, not a collation.
     */
    async search(query: string, limit = 25, skip = 0) {
        return this.collection
            .find(nameSearchFilter(query))
            .sort(LIST_ORDER)
            .skip(skip)
            .limit(limit)
            .toArray();
    }

    /**
     * Adjusts the cached member count.
     *
     * Always called *after* the membership write it accounts for: a crash in
     * between then leaves the count too high, which is cosmetic and self-heals
     * on the next detail read. The other order can leave a member in a tag
     * whose count says zero, which reads as corruption.
     */
    async bumpMembers(_id: bigint, by: number) {
        return this.updateOne({ _id }, { $inc: { memberCount: by } } as object);
    }

    /** Overwrites the cached count with a freshly measured one. */
    async syncMembers(_id: bigint, memberCount: number) {
        return this.updateOne({ _id }, { $set: { memberCount } } as object);
    }
}
