import type { FastifyRequest } from "fastify";
import { NotTagOwnerError } from "./errors";
import { EntityNotFoundError } from "@core/errors/api";
import { TagJoinMode, type MongoTag } from "./entity";

export type TagFilter = Partial<Pick<MongoTag, "_id" | "name">>;

/** Snowflake-shaped path parameter, matching the other modules' routes. */
export const SNOWFLAKE_PARAM = {
    type: "string",
    minLength: 16,
    maxLength: 20,
    pattern: "^[1-9][0-9]*$",
} as const;

/**
 * Tag names are short and ASCII so they read cleanly as a `#chip` beside a
 * username, and so no two can differ only by invisible characters.
 */
export const NAME_SCHEMA = {
    type: "string",
    minLength: 1,
    maxLength: 12,
    pattern: "^[a-zA-Z0-9_-]+$",
} as const;

/**
 * A tag-name search term.
 *
 * The same alphabet as `NAME_SCHEMA` rather than a free string: a term that
 * cannot match any legal name is a query the database should never see, and
 * restricting it here means the value reaching the regex has no metacharacters
 * in it. `minLength: 1` because names are as short as one character.
 */
export const SEARCH_SCHEMA = {
    type: "string",
    minLength: 1,
    maxLength: 12,
    pattern: "^[a-zA-Z0-9_-]+$",
} as const;

export const COLOR_SCHEMA = {
    oneOf: [{ type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, { type: "null" }],
} as const;

export const JOIN_MODE_SCHEMA = {
    type: "integer",
    enum: [TagJoinMode.Public, TagJoinMode.Request],
} as const;

export const LIMIT_SCHEMA = {
    type: "integer",
    minimum: 1,
    maximum: 100,
} as const;

export const SKIP_SCHEMA = {
    type: "integer",
    minimum: 0,
    maximum: 100_000,
} as const;

/** Loads a live tag by id, 404ing on one that never existed or was disbanded. */
export async function requireTag(
    request: FastifyRequest,
    id: string,
): Promise<MongoTag> {
    const tag = await request.server.repository.tags.findLive(BigInt(id));
    if (!tag) throw new EntityNotFoundError("tag");

    return tag;
}

/**
 * As `requireTag`, but only for the tag's owner.
 *
 * Deliberately 403 rather than 404: a tag is public, so hiding its existence
 * buys nothing and "you are not the owner" is the clearer answer.
 */
export async function requireOwnedTag(
    request: FastifyRequest,
    id: string,
): Promise<MongoTag> {
    const tag = await requireTag(request, id);

    if (tag.owner !== request.user!._id) throw new NotTagOwnerError();

    return tag;
}
