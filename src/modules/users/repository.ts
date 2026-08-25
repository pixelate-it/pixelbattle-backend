import { randomInt } from "crypto";
import { MongoBaseRepository } from "@core/database";
import type { Collection, IndexDescription } from "mongodb";
import { UserRole, type MongoUser } from "./entity";
import { fitUsername, suffixUsername } from "./username";

const USERNAME_INDEX = "username_1";

/** Mongo's duplicate-key error, raised by the unique index on `username`. */
const DUPLICATE_KEY = 11000;

/** One try with the provider's own name, then a few suffixed attempts. */
const UPSERT_ATTEMPTS = 5;

export class UserRepository extends MongoBaseRepository<MongoUser> {
    protected constructor(collection: Collection<MongoUser>) {
        super(collection, ["_id", "username"]);
    }

    static async init(collection: Collection<MongoUser>) {
        await collection.createIndexes([{ key: { tag: 1 } }]);

        /* Case-insensitive uniqueness (strength 2 ignores case and accents),
         * so "Bob" cannot be registered alongside "bob" and impersonate them.
         * A collation change is not an amendment Mongo will accept in place,
         * hence drop-and-recreate - and an existing database may already hold
         * pairs that only differ by case, which makes the unique build fail.
         * Log and keep the case-sensitive index in that case: losing the
         * stronger guarantee beats refusing to boot. */
        const username: IndexDescription = {
            key: { username: 1 },
            name: USERNAME_INDEX,
            unique: true,
            collation: { locale: "en", strength: 2 },
        };

        try {
            await collection.createIndexes([username]);
        } catch (err) {
            const code = (err as { code?: number }).code;

            // 85/86 are IndexOptionsConflict/IndexKeySpecsConflict - an index
            // on the same key with different options is already there.
            if (code !== 85 && code !== 86) throw err;

            await collection.dropIndex(USERNAME_INDEX);

            try {
                await collection.createIndexes([username]);
            } catch (retryErr) {
                console.error(
                    "users.username left case-sensitive - resolve the " +
                        "duplicates below and restart to tighten it",
                    retryErr,
                );

                await collection.createIndexes([
                    {
                        key: { username: 1 },
                        name: USERNAME_INDEX,
                        unique: true,
                    },
                ]);
            }
        }

        return new UserRepository(collection);
    }

    async findByUsername(username: string) {
        return this.findByField("username", username);
    }

    async search(query: string) {
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        return this.collection
            .find({ username: { $regex: `^${escaped}`, $options: "i" } })
            .project({ _id: 1, username: 1, role: 1 })
            .limit(10)
            .toArray();
    }

    /**
     * Links a provider identity, creating the account on first sign-in.
     *
     * The provider's username is only a starting suggestion: it has to clear
     * the unique index, and someone may already hold it - either genuinely or
     * by having claimed it through PATCH /users/me. A first login must not 500
     * because of that, so a taken name gets a numeric suffix and the caller
     * can rename later.
     */
    async upsert(
        providerName: string,
        _id: bigint,
        data: { id: string; username: string },
    ) {
        /* Cut to the length the API enforces before it is stored, not after:
         * a provider's name can be twice the limit, and a user holding one
         * could never edit their profile again - every PATCH they sent,
         * including one setting the same name back, was refused for length. */
        const base = fitUsername(data.username);

        for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt++) {
            // Suffixing trims the base rather than overflowing the limit.
            const username = attempt
                ? suffixUsername(base, String(randomInt(1, 10_000)))
                : base;

            try {
                return await this.updateOne(
                    { _id },
                    {
                        $set: {
                            [`connections.${providerName}`]: {
                                visible: true,
                                ...data,
                            },
                        },
                        $setOnInsert: {
                            username,
                            tag: null,
                            badges: 0,
                            avatar: null,
                            banned: null,
                            role: UserRole.User,
                        },
                    },
                    { upsert: true },
                );
            } catch (err) {
                if ((err as { code?: number }).code !== DUPLICATE_KEY)
                    throw err;
            }
        }

        throw new Error(
            `could not find a free username for ${providerName}:${data.username}`,
        );
    }
}
