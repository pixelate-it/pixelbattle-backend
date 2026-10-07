import { InvalidScheduleError } from "../errors";

/* Room for "start it now": an admin's clock, a slow form, the request's own
 * round trip. */
const SLACK_MS = 60_000;

/**
 * Refuses a start time already behind us.
 *
 * A game due at once is started by the next tick, and starting one ends
 * whatever is running - so a mistyped year or a date picker left on today
 * ended the live season within fifteen seconds, with nothing between the typo
 * and the seal. A season that should start right away can still be given
 * "now".
 */
export function assertNotPast(startsAt: number | Date) {
    if (+startsAt < Date.now() - SLACK_MS)
        throw new InvalidScheduleError("startsAt is in the past");
}
