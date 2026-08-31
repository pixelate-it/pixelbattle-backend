/** Postgres's unique_violation SQLSTATE, raised by any unique index or constraint. */
const UNIQUE_VIOLATION = "23505";

/**
 * Whether `err` is a Postgres unique-violation - optionally scoped to one
 * named constraint or index, via `err.constraint` (populated by `pg` for a
 * unique_violation regardless of whether the index was declared as a named
 * `CONSTRAINT` or a bare `CREATE UNIQUE INDEX`).
 *
 * The `constraint` argument matters the moment a table gains a *second*
 * unique index: a bare `err.code === "23505"` check can't tell which one
 * fired, so a caller written for one constraint would misreport a violation
 * of the other as its own. Pass it whenever the table this can fire against
 * has more than one unique index.
 */
export function isDuplicateKeyError(
    err: unknown,
    constraint?: string,
): boolean {
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr?.code !== UNIQUE_VIOLATION) return false;

    return constraint === undefined || pgErr.constraint === constraint;
}
