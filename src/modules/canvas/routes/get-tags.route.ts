import type { FastifyInstance, RouteOptions } from "fastify";

interface TagStanding {
    id: string;
    name: string | null;
    color: string | null;
    count: number;
    /**
     * Whether the tag behind these pixels has since been dissolved.
     *
     * A disband frees the name at once, so a live tag may already be wearing
     * it - which is how the same name comes to sit in two rows of one board.
     * Without this the two are indistinguishable, and the dead one is a link
     * to a tag page that 404s.
     */
    disbanded: boolean;
}

interface Leaderboard {
    pixels: { all: number; used: number; unused: number };
    tags: TagStanding[];
}

const TOP = 10;

/* Half the client's poll interval, so a panel asking every 30s never lands on
 * an entry that is about to expire and sees at most one stale round. The scan
 * behind it is bounded by the canvas, not by traffic - the single-flight cache
 * below is what keeps concurrent callers down to one. */
const TTL = 15_000;

/**
 * Single-flight cache.
 *
 * Storing the in-flight *promise* rather than only the result is what makes
 * this safe: building a standing means scanning every pixel on the canvas -
 * 1.5M entries at the size cap, synchronously - and then waiting on Mongo for
 * the names. Caching only the result leaves that whole window uncovered, so
 * every request arriving after expiry starts its own scan.
 */
let cached: { value: Promise<Leaderboard>; expires: number } | null = null;

/** Exported for the tests; the route reaches it through the cache below. */
export async function build(app: FastifyInstance): Promise<Leaderboard> {
    const counts = new Map<bigint, number>();
    let used = 0;
    let unused = 0;

    for (const { tag } of app.canvas.pixels.values()) {
        if (tag === null) {
            unused++;
            continue;
        }

        counts.set(tag, (counts.get(tag) ?? 0) + 1);
        used++;
    }

    /* Resolved before the top-N cut, not after. Two reasons: an id with no
     * document must not occupy a row that a real tag has earned, and it must
     * not be *shown* - the frontend renders a nameless standing as "no tag",
     * so several orphaned ids came out as a column of identical rows.
     *
     * Disbanded tags are a different case and are deliberately still resolved:
     * the document survives a disband precisely so their pixels keep the name
     * they were painted under. */
    const documents = await app.repository.tags.collection
        .find({ _id: { $in: [...counts.keys()] } })
        .project<{
            _id: bigint;
            name: string;
            color: string | null;
            disbandedAt: Date | null;
        }>({
            _id: 1,
            name: 1,
            color: 1,
            disbandedAt: 1,
        })
        .toArray();

    const byId = new Map(documents.map((tag) => [tag._id, tag]));

    const named: [bigint, number][] = [];

    for (const [id, count] of counts) {
        const tag = byId.get(id);

        if (tag) {
            named.push([id, count]);
            continue;
        }

        /* Metadata pointing at a tag that no longer exists - a hard delete, or
         * a fixture. It is not a team, so its pixels belong with the untagged
         * ones rather than in a standing nobody can click through to. */
        used -= count;
        unused += count;
    }

    const top = named.sort(([, a], [, b]) => b - a).slice(0, TOP);

    return {
        pixels: { all: used + unused, used, unused },
        tags: top.map(([id, count]) => ({
            id: id.toString(),
            name: byId.get(id)!.name,
            color: byId.get(id)!.color,
            count,
            /* A legacy document predating the field reads as live, which is
             * what it was: the column was added with the disband flow. */
            disbanded: (byId.get(id)!.disbandedAt ?? null) !== null,
        })),
    };
}

export const getTags: RouteOptions = {
    method: "GET",
    url: "/tag",
    config: {
        rateLimit: {
            max: 5,
            timeWindow: 2500,
        },
    },
    async handler(request, response) {
        const now = Date.now();

        if (!cached || cached.expires <= now) {
            const value = build(request.server);

            cached = { value, expires: now + TTL };

            // A failed build must not be served for the rest of the window.
            value.catch(() => {
                if (cached?.value === value) cached = null;
            });
        }

        return response.send(await cached.value);
    },
};
