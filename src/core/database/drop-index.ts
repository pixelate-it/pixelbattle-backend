import type { Collection, Document } from "mongodb";

/** Mongo's IndexNotFound. */
const INDEX_NOT_FOUND = 27;

/**
 * Removes an index a previous version of the schema built, if it is still
 * there.
 *
 * `createIndexes` only ever adds, so an index whose key no longer describes
 * anything - a field that has been dropped, say - survives every deploy and
 * every fresh boot of an old database, costing writes and implying the field
 * still exists to whoever reads `getIndexes()` next. A missing index is the
 * expected case (new databases, second boot), so that alone is not an error;
 * anything else is, and is left to the caller's boot to fail on.
 */
export async function dropIndexIfExists<T extends Document>(
    collection: Collection<T>,
    name: string,
) {
    try {
        await collection.dropIndex(name);

        return true;
    } catch (err) {
        if ((err as { code?: number }).code === INDEX_NOT_FOUND) return false;

        throw err;
    }
}
