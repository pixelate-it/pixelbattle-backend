import type { FastifyInstance } from "fastify";

export interface TagRef {
    id: bigint;
    name: string;
    color: string | null;
    /** Disbanded: its pixels are still there, and hold nothing. */
    disbanded: boolean;
}

/**
 * The tags a territory response names, each once, for the client to look
 * names and colours up in. One batched read; an id with no row behind it is
 * simply absent, and the client shows such a sector as nobody's.
 */
export async function tagRefs(
    app: FastifyInstance,
    ids: Iterable<bigint>,
): Promise<TagRef[]> {
    const documents = await app.repository.tags.findByIds([...new Set(ids)]);

    return documents.map((tag) => ({
        id: tag.id,
        name: tag.name,
        color: tag.color,
        disbanded: tag.disbandedAt !== null,
    }));
}
