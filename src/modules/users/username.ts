/* The one place a username's shape is decided. Kept in sync with the frontend's
 * src/utils/username.ts, which validates for feedback - these are the rules
 * that actually hold, since the client can be skipped entirely. */
export const USERNAME_PATTERN = "^[a-zA-Z0-9_.-]+$";
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 16;

/**
 * Cuts an OAuth provider's name down to something this API would accept.
 *
 * A username arriving through a login is never validated - it is whatever
 * Discord, Google, Twitch or GitHub says it is, and those are longer than what
 * `PATCH /users/:id` allows (Discord alone permits 32). Left as-is, signing up
 * with a long name granted a username the rule does not permit and its owner
 * could never re-enter: every edit they made, including changing it back, was
 * refused for length.
 *
 * Only the length is touched. Characters outside the pattern are left alone
 * deliberately: trimming those would rename a good part of the player base on
 * their next login, and unlike length it is not something an edit later
 * contradicts - an existing name simply stays as it is until its owner picks a
 * new one.
 */
export function fitUsername(raw: string): string {
    // Trimmed on both sides of the cut: the cut itself can land on a space.
    const trimmed = raw.trim().slice(0, USERNAME_MAX_LENGTH).trim();

    /* Providers do not hand out names this short, so this is for the truncation
     * above landing on trailing space, and for anything exotic. A name is
     * required to be unique, and "usr" is not - the suffix retry in
     * UserRepository.upsert is what settles that, as it does for a collision
     * between two real names. */
    return trimmed.length >= USERNAME_MIN_LENGTH ? trimmed : "usr";
}

/**
 * Appends `suffix` while keeping the result inside the limit, trimming the base
 * rather than overflowing it.
 */
export function suffixUsername(base: string, suffix: string): string {
    const room = USERNAME_MAX_LENGTH - suffix.length;

    return `${base.slice(0, Math.max(room, 0))}${suffix}`;
}
