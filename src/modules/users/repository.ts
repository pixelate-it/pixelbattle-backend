import { randomInt } from "crypto";
import { BaseRepository, escapeLike } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";
import {
    UserRole,
    type MongoUser,
    type UserAuth,
    type UserAuthKey,
} from "./entity";
import { fitUsername, suffixUsername } from "./username";

/** Postgres's duplicate-key error (unique_violation), raised by the unique
 * index on `username` or on `user_connections(provider, external_id)`. */
const DUPLICATE_KEY = "23505";

/** One try with the provider's own name, then a few suffixed attempts. */
const UPSERT_ATTEMPTS = 5;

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

    async findByUsername(username: string) {
        return this.findByField("username", username);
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
                await this.db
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

                break;
            } catch (err) {
                if ((err as { code?: string }).code !== DUPLICATE_KEY)
                    throw err;

                if (attempt === UPSERT_ATTEMPTS - 1) {
                    throw new Error(
                        `could not find a free username for ${providerName}:${data.username}`,
                    );
                }
            }
        }

        await this.db
            .insertInto("user_connections")
            .values({
                user_id: id,
                provider: providerName,
                external_id: data.id,
                username: data.username,
                visible: true,
            })
            .onConflict((oc) =>
                oc.columns(["user_id", "provider"]).doUpdateSet({
                    external_id: data.id,
                    username: data.username,
                    visible: true,
                }),
            )
            .execute();

        return this.findById(id);
    }
}
