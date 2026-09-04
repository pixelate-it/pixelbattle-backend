import { describe, expect, test } from "bun:test";
import { TagNameTakenError, TagRenameCooldownError } from "./errors";
import { patch } from "./routes/patch.route";
import { UserRole } from "@modules/users/entity";

const OWNER = 1n;

// Each call gets its own tag id - `renameCooldown` is a real module-level
// singleton, so two tests renaming the same id would see each other's
// cooldown, same as two renames of one real tag would.
let nextTag = 10n;

/**
 * Drives the rename route's handler directly.
 *
 * The name check is decided in the handler, so this stands in for the two
 * repository reads it makes and asserts on whether the write was reached.
 */
function makeRequest({
    name = "Sevlig",
    // "self" stands in for the tag's own id, which isn't known until this
    // call picks one - see `nextTag` above.
    holder = null as { id: bigint } | "self" | null,
    // Pass a fixed id to reuse the same tag across calls - what the
    // cooldown tests need, as opposed to every other test here, which wants
    // a fresh tag so `renameCooldown`'s real module-level state can't leak
    // between them.
    id = nextTag++,
    role = UserRole.User,
}: {
    name?: string;
    holder?: { id: bigint } | "self" | null;
    id?: bigint;
    role?: UserRole;
} = {}) {
    let written: object | null = null;

    const tag = {
        id,
        name: "koti",
        owner: OWNER,
        disbandedAt: null,
    };

    const resolvedHolder = holder === "self" ? { id: tag.id } : holder;

    const request = {
        user: { id: role === UserRole.User ? OWNER : OWNER + 1n, role },
        params: { id: tag.id.toString() },
        body: { name },
        server: {
            repository: {
                tags: {
                    findLive: async () => tag,
                    findByName: async () => resolvedHolder,
                    updateOne: async (_filter: object, update: object) => {
                        written = update;
                        return { ...tag, name };
                    },
                },
                // Only reached on a moderator's own rename, to build the
                // webhook record - see `requireOwnedOrModeratedTag`.
                users: {
                    findById: async () => ({ id: OWNER, username: "owner" }),
                },
            },
        },
    };

    const response = { code: () => response, send: () => response };

    return {
        run: () =>
            (
                patch.handler as never as (
                    req: unknown,
                    res: unknown,
                ) => Promise<unknown>
            )(request, response),
        wasWritten: () => written !== null,
    };
}

describe("renaming a tag", () => {
    test("refuses a name a live tag holds", async () => {
        const attempt = makeRequest({ holder: { id: 99n } });

        expect(attempt.run()).rejects.toBeInstanceOf(TagNameTakenError);
        expect(attempt.wasWritten()).toBe(false);
    });

    test("allows a name only a dissolved tag holds", async () => {
        /* findByName excludes a dissolved tag, so the mock returning null
         * here stands in for "nothing live has this name" - the leaderboard
         * is expected to carry the name twice for as long as the old row's
         * pixels are on the canvas, and marks that row rather than linking
         * to it. */
        const attempt = makeRequest({ holder: null });

        await attempt.run();

        expect(attempt.wasWritten()).toBe(true);
    });

    test("does not count the tag's own name against it", async () => {
        // Changing nothing but the case is still a rename.
        const attempt = makeRequest({ holder: "self" });

        await attempt.run();

        expect(attempt.wasWritten()).toBe(true);
    });
});

describe("the rename cooldown", () => {
    test("refuses a second rename before it expires", async () => {
        const id = nextTag++;

        await makeRequest({ id, name: "First" }).run();

        const second = makeRequest({ id, name: "Second" });

        expect(second.run()).rejects.toBeInstanceOf(TagRenameCooldownError);
        expect(second.wasWritten()).toBe(false);
    });

    test("does not apply to a moderator's rename", async () => {
        const id = nextTag++;

        // Owner's own rename arms the cooldown...
        await makeRequest({ id, name: "First" }).run();

        // ...but a moderator overriding ownership isn't held to it.
        const asModerator = makeRequest({
            id,
            name: "Second",
            role: UserRole.Moderator,
        });

        await asModerator.run();

        expect(asModerator.wasWritten()).toBe(true);
    });
});
