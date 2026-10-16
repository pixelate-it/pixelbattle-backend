import { randomInt } from "crypto";
import {
    BaseRepository,
    escapeLike,
    isDuplicateKeyError,
} from "@core/database";
import type { Database } from "@core/database/schema";
import { sql, type Kysely } from "kysely";
import {
    UserRole,
    type MongoUser,
    type UserAuth,
    type UserAuthKey,
} from "./entity";
import { fitUsername, suffixUsername } from "./username";

/** One try with the provider's own name, then a few suffixed attempts. */
const UPSERT_ATTEMPTS = 5;

/**
 * Thrown to unwind `upsert`'s transaction when two first-time logins for the
 * same external identity race each other - see the method's own note.
 */
class ConnectionRace extends Error {}

export class UserRepository extends BaseRepository<
    Database,
    "users",
    "id" | "username"
> {
    protected constructor(db: Kysely<Database>) {
        super(db, "users", ["id", "username"]);
    }

    static init(db: Kysely<Database>) {
        return new UserRepository(db);
    }

    /**
     * A user by username, matched without regard to case - `users_username_ci_uidx`
     * is built on `lower(username)`, same reasoning as `TagRepository.findByName`.
     * Deliberately not `findByField`: that caches under the exact string handed
     * in, and "Bob"/"bob" would then occupy two pointers for one row, only one
     * of which a rename actually evicts.
     */
    async findByUsername(username: string) {
        return this.findOne((eb) =>
            eb(sql`lower(username)`, "=", username.toLowerCase()),
        );
    }

    /** Every moderator or above - `GET /moderators`. */
    async findModerators() {
        return this.findMany((eb) => eb("role", ">=", UserRole.Academy));
    }

    /** A page of a tag's membership, oldest joined first. */
    async findByTag(tag: bigint, limit = 25, skip = 0) {
        return this.findMany(
            { tag },
            { orderBy: ["id", "asc"], limit, offset: skip },
        );
    }

    /** Every filename a user currently has as an avatar - `AvatarService.cleanup`. */
    async listAvatarHashes(): Promise<string[]> {
        const rows = await this.findMany((eb) => eb("avatar", "is not", null));
        return rows.map((row) => row.avatar as string);
    }

    /**
     * Clears `tag` for every current member, on disband.
     *
     * Reads the members first so `updateMany` can invalidate them by the
     * `tag` value they're about to lose - without this every member, the
     * owner first among them, keeps reading back the disbanded tag for a
     * full `cacheTTL`: the profile still shows it, `POST /tags` refuses with
     * AlreadyInTag, and leaving fails because the database already says they
     * left.
     */
    async clearTagForMembers(tag: bigint): Promise<number> {
        const members = await this.findMany({ tag });
        return this.updateMany({ tag }, { tag: null }, members);
    }

    /**
     * Moves a user into a tag, but only if the tag is still live - one
     * statement, so a concurrent disband can't land between reading the
     * tag's state and writing the membership. Bypasses updateOne's flat
     * filter shape for the same reason bumpMembers bypasses its flat
     * Updateable shape: what this needs to condition on lives on a
     * different table.
     */
    async claimTagMembership(user: bigint, tag: bigint) {
        const issuedAt = this.writeWatermark();

        const result = await this.db
            .updateTable("users")
            .set({ tag })
            .where("id", "=", user)
            .where("tag", "is", null)
            .where((eb) =>
                eb.exists(
                    eb
                        .selectFrom("tags")
                        .select("id")
                        .where("id", "=", tag)
                        .where("disbandedAt", "is", null)
                        /* A snapshot read alone let a join commit after a
                         * disband's member clear had already taken its own
                         * snapshot, stranding the user in a dead tag. SHARE
                         * conflicts with the disband's row update, so the join
                         * waits for it and then re-reads the row. Taken before
                         * the users row, the order `leaveTag` locks in too. */
                        .forShare(),
                ),
            )
            .returningAll()
            .executeTakeFirst();

        if (!result) return null;

        return this.settleWrite(result, issuedAt);
    }

    /**
     * Takes a user out of a tag, unless they own it - decided under the tag
     * row's lock.
     *
     * `removeMember` used to test ownership against a tag row read earlier and
     * then clear the membership in a separate statement, so a transfer to this
     * user landing in between made them the owner of a tag they were no
     * longer in: free to join another while still administering this one.
     * `TagRepository.transferOwnership` takes the same row lock first, so the
     * two are ordered, and each reads the other's outcome once it has the
     * lock.
     */
    async leaveTag(
        user: bigint,
        tag: bigint,
    ): Promise<MongoUser | "owner" | null> {
        const issuedAt = this.writeWatermark();

        const result = await this.db.transaction().execute(async (trx) => {
            const locked = await trx
                .selectFrom("tags")
                .select(["owner", "disbandedAt"])
                .where("id", "=", tag)
                /* NO KEY: still exclusive against transferOwnership's own
                 * lock, but not against the KEY SHARE a join's users.tag
                 * foreign-key check takes - those need not queue here. */
                .forNoKeyUpdate()
                .executeTakeFirst();

            /* A disbanded tag has nobody left to administer, so even its
             * owner may walk out - which is the way out for anyone a failed
             * disband left pointing at it. */
            if (locked?.owner === user && !locked.disbandedAt)
                return "owner" as const;

            return (
                (await trx
                    .updateTable("users")
                    .set({ tag: null })
                    .where("id", "=", user)
                    .where("tag", "=", tag)
                    .returningAll()
                    .executeTakeFirst()) ?? null
            );
        });

        if (result === "owner" || result === null) return result;

        return this.settleWrite(result, issuedAt);
    }

    /**
     * `GET /users/search` is public - projected the same way `GET
     * /moderators` is, rather than handing back `findMany`'s `selectAll()`
     * rows (`banned`, `badges`, `avatar`, `tag` included) to anyone who asks.
     */
    async search(query: string) {
        const pattern = `${escapeLike(query)}%`;

        const rows = await this.findMany(
            (eb) => eb("username", "ilike", pattern),
            { limit: 10 },
        );

        return rows.map(({ id, username, role }) => ({ id, username, role }));
    }

    /** The account a linked provider identity resolves to, if any. */
    async findByConnection(
        provider: UserAuthKey,
        externalId: string,
    ): Promise<MongoUser | null> {
        const row = await this.db
            .selectFrom("user_connections")
            .innerJoin("users", "users.id", "user_connections.user_id")
            .selectAll("users")
            .where("user_connections.provider", "=", provider)
            .where("user_connections.external_id", "=", externalId)
            .executeTakeFirst();

        return row ?? null;
    }

    /** Every provider identity linked to an account, keyed by provider. */
    async findConnections(userId: bigint): Promise<UserAuth> {
        const rows = await this.db
            .selectFrom("user_connections")
            .selectAll()
            .where("user_id", "=", userId)
            .execute();

        const connections: UserAuth = {};
        for (const row of rows) {
            connections[row.provider as UserAuthKey] = {
                visible: row.visible,
                username: row.username,
                id: row.external_id,
            };
        }
        return connections;
    }

    /**
     * Links a provider identity, creating the account on first sign-in.
     *
     * The provider's username is only a starting suggestion: it has to clear
     * the unique index, and someone may already hold it - either genuinely or
     * by having claimed it through PATCH /users/me. A first login must not 500
     * because of that, so a taken name gets a numeric suffix and the caller
     * can rename later.
     *
     * The `users` row is `INSERT ... ON CONFLICT (id) DO NOTHING` - equivalent
     * to Mongo's `$setOnInsert`, since nothing here may touch a user's
     * username/role/badges/avatar on a *returning* login. The linked identity
     * itself (`user_connections`) is a separate, unconditional upsert: that
     * part refreshes on every login regardless of whether the account is new.
     *
     * Both writes happen inside one transaction - Mongo's `upsert` was a
     * single atomic `findOneAndUpdate`, and nothing here re-established that
     * once it became two statements: a crash or redeploy between them used to
     * leave a `users` row with no linked identity, invisible to
     * `findByConnection` and re-created from scratch (a second account, under
     * a new snowflake) on the next login. Each retry attempt is its own
     * transaction rather than one transaction wrapping the whole loop - a
     * failed statement aborts the transaction it's in, so retrying inside the
     * *same* one would just fail every attempt after the first with "current
     * transaction is aborted" instead of actually retrying.
     */
    async upsert(
        providerName: UserAuthKey,
        id: bigint,
        data: { id: string; username: string },
    ): Promise<MongoUser | null> {
        const base = fitUsername(data.username);

        for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt++) {
            // Suffixing trims the base rather than overflowing the limit.
            const username = attempt
                ? suffixUsername(base, String(randomInt(1, 10_000)))
                : base;

            try {
                await this.db.transaction().execute(async (trx) => {
                    await trx
                        .insertInto("users")
                        .values({
                            id,
                            username,
                            tag: null,
                            badges: "0",
                            avatar: null,
                            banned: null,
                            role: UserRole.User,
                        })
                        .onConflict((oc) => oc.column("id").doNothing())
                        .execute();

                    try {
                        await trx
                            .insertInto("user_connections")
                            .values({
                                user_id: id,
                                provider: providerName,
                                external_id: data.id,
                                username: data.username,
                                visible: true,
                            })
                            .onConflict((oc) =>
                                oc
                                    .columns(["user_id", "provider"])
                                    /* Not `visible`: that is the owner's
                                     * choice, and every login used to set it
                                     * back to public. */
                                    .doUpdateSet({
                                        external_id: data.id,
                                        username: data.username,
                                    }),
                            )
                            .execute();
                    } catch (err) {
                        /* The (user_id, provider) conflict target above only
                         * catches a *returning* login re-linking its own row -
                         * this is the table's *other* unique index, hit when
                         * two first-time logins for the same external identity
                         * race each other: both miss findByConnection, both
                         * mint a distinct snowflake, and the second one's
                         * insert collides here. Thrown to roll the whole
                         * transaction back - this attempt's freshly minted
                         * `users` row included, so it never sits orphaned -
                         * and conceded to whoever actually won. */
                        if (
                            isDuplicateKeyError(
                                err,
                                "user_connections_provider_external_id_uidx",
                            )
                        ) {
                            throw new ConnectionRace();
                        }
                        throw err;
                    }
                });

                return this.findById(id);
            } catch (err) {
                if (err instanceof ConnectionRace) {
                    return this.findByConnection(providerName, data.id);
                }

                if (!isDuplicateKeyError(err, "users_username_ci_uidx")) {
                    throw err;
                }

                if (attempt === UPSERT_ATTEMPTS - 1) {
                    throw new Error(
                        `could not find a free username for ${providerName}:${data.username}`,
                    );
                }
            }
        }

        return null;
    }
}
