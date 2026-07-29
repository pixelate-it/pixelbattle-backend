import type { FastifyInstance, RouteOptions } from "fastify";

interface TagStanding {
    id: string;
    name: string | null;
    colour: string | null;
    count: number;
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

async function build(app: FastifyInstance): Promise<Leaderboard> {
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

    const top = [...counts.entries()]
        .sort(([, a], [, b]) => b - a)
        .slice(0, TOP);

    /* Disbanded tags are deliberately still resolved - their pixels are still
     * on the canvas, and a standing that renders them nameless would be a
     * worse lie than showing the name they were painted under. */
    const documents = await app.repository.tags.collection
        .find({ _id: { $in: top.map(([id]) => id) } })
        .project<{ _id: bigint; name: string; colour: string | null }>({
            _id: 1,
            name: 1,
            colour: 1,
        })
        .toArray();

    const byId = new Map(documents.map((tag) => [tag._id, tag]));

    return {
        pixels: { all: used + unused, used, unused },
        tags: top.map(([id, count]) => ({
            id: id.toString(),
            name: byId.get(id)?.name ?? null,
            colour: byId.get(id)?.colour ?? null,
            count,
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
