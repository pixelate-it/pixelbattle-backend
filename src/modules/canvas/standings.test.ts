import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { build } from "./routes/get-tags.route";

interface TagDoc {
    _id: bigint;
    name: string;
    color: string | null;
    disbandedAt: Date | null;
}

/**
 * The leaderboard reads the live canvas and then one projection of the tags
 * collection, so a stand-in for those two is the whole world it needs.
 */
function makeApp(pixels: (bigint | null)[], tags: TagDoc[]): FastifyInstance {
    const collection = {
        find: (filter: { _id: { $in: bigint[] } }) => ({
            project: () => ({
                toArray: async () =>
                    tags.filter((tag) => filter._id.$in.includes(tag._id)),
            }),
        }),
    };

    return {
        canvas: {
            pixels: new Map(pixels.map((tag, id) => [id, { tag }])),
        },
        repository: { tags: { collection } },
    } as unknown as FastifyInstance;
}

const live = (id: bigint, name: string): TagDoc => ({
    _id: id,
    name,
    color: null,
    disbandedAt: null,
});

const disbanded = (id: bigint, name: string): TagDoc => ({
    ...live(id, name),
    disbandedAt: new Date(1_800_000_000_000),
});

describe("tag standings", () => {
    test("flags a row whose tag has been dissolved", async () => {
        /* A disband frees the name immediately, so the board can hold the same
         * one twice - the flag is the only thing telling the two apart, and
         * the only thing stopping the dead one being offered as a link to a
         * page that 404s. */
        const app = makeApp(
            [1n, 1n, 1n, 2n, 2n],
            [live(1n, "Sevlig"), disbanded(2n, "Sevlig")],
        );

        const { tags } = await build(app);

        expect(tags).toEqual([
            {
                id: "1",
                name: "Sevlig",
                color: null,
                count: 3,
                disbanded: false,
            },
            {
                id: "2",
                name: "Sevlig",
                color: null,
                count: 2,
                disbanded: true,
            },
        ]);
    });

    test("reads a document predating the field as live", async () => {
        const legacy = { _id: 1n, name: "old", color: null } as TagDoc;
        const app = makeApp([1n], [legacy]);

        const { tags } = await build(app);

        expect(tags[0]!.disbanded).toBe(false);
    });

    test("still counts a dissolved tag's pixels as attributed", async () => {
        // Its pixels are painted and on the canvas; only its team is gone.
        const app = makeApp([1n, null], [disbanded(1n, "gone")]);

        expect((await build(app)).pixels).toEqual({
            all: 2,
            used: 1,
            unused: 1,
        });
    });

    test("moves a tag with no document at all to the untagged pile", async () => {
        // A hard delete or a fixture - not a team, so not a row either.
        const app = makeApp([7n, 7n], []);

        const { pixels, tags } = await build(app);

        expect(tags).toEqual([]);
        expect(pixels).toEqual({ all: 2, used: 0, unused: 2 });
    });
});
