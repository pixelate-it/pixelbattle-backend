import { Snowflake } from "@shared";
import { config } from "@core/config";

export const snowflake = new Snowflake(config.workerId);

/**
 * When a snowflake was minted.
 *
 * Ids are generated at insert time, so this *is* the document's creation time
 * - which is why no entity stores a `createdAt`. A stored copy would be the
 * same millisecond written twice, free to disagree with the id and impossible
 * to reconcile afterwards. Sorting by `_id` is creation order for the same
 * reason, and costs nothing on top of the primary key.
 *
 * The trade is that the epoch baked into `Snowflake` is now load-bearing for
 * every historical timestamp, not just for new ids. It was already what
 * `isValid` compares against, so this widens an existing commitment rather
 * than making a new one - but changing it silently re-dates the database.
 *
 * Only meaningful for ids this process minted. Anything that ever imports or
 * restores documents under preserved ids has to carry its own timestamp.
 */
export function createdAt(id: bigint | string) {
    return new Date(Snowflake.decode(id).timestamp);
}
