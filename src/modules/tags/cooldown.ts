import { Cooldown } from "@utils/cooldown";

/**
 * How long after a rename a tag must wait before its next one, keyed by tag
 * id - not by owner, since the cost is meant to attach to the tag being
 * renamed rather than to whoever currently holds it (a transfer should not
 * reset it).
 *
 * The constructor argument is only the sweep interval for expired entries;
 * the duration of any given cooldown comes from `config.tags.renameCooldownMs`
 * at `set()` time.
 */
export const renameCooldown = new Cooldown<bigint>(5 * 60 * 1000);
