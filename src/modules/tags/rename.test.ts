import { describe, expect, test } from "bun:test";
import { TagNameTakenError } from "@core/errors/api";
import { patch } from "./routes/patch.route";

const OWNER = 1n;
const TAG = 10n;

/**
 * Drives the rename route's handler directly.
 *
 * The name check is decided in the handler, so this stands in for the two
 * repository reads it makes and asserts on whether the write was reached.
 */
function makeRequest({
    name = "Sevlig",
    holder = null as { _id: bigint } | null,
}) {
    let written: object | null = null;

    const tag = {
        _id: TAG,
        name: "koti",
        owner: OWNER,
        disbandedAt: null,
    };

    const request = {
        user: { _id: OWNER, role: 0 },
        params: { id: TAG.toString() },
        body: { name },
        server: {
            repository: {
                tags: {
                    findLive: async () => tag,
                    findNameHolder: async () => holder,
                    updateOne: async (_filter: object, update: object) => {
                        written = update;
                        return { ...tag, name };
                    },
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
    test("refuses a name a dissolved tag still holds", async () => {
        /* The unique index only covers live tags, so this slipped through it
         * and put two tags of the same name on one leaderboard - reported
         * twice, the second time after only the leaderboard was fixed. */
        const attempt = makeRequest({ holder: { _id: 99n } });

        expect(attempt.run()).rejects.toBeInstanceOf(TagNameTakenError);
        expect(attempt.wasWritten()).toBe(false);
    });

    test("does not count the tag's own name against it", async () => {
        // Changing nothing but the case is still a rename.
        const attempt = makeRequest({ holder: { _id: TAG } });

        await attempt.run();

        expect(attempt.wasWritten()).toBe(true);
    });

    test("allows a name nobody holds", async () => {
        const attempt = makeRequest({ holder: null });

        await attempt.run();

        expect(attempt.wasWritten()).toBe(true);
    });
});
