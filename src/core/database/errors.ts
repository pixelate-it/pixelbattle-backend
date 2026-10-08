/** Postgres's unique_violation SQLSTATE, raised by any unique index or constraint. */
const UNIQUE_VIOLATION = "23505";

/**
 * SQLSTATEs that say the database was unavailable or busy, not that the query
 * was wrong: connection failures (class 08), a statement timeout or other
 * cancel (57014), shutdown and startup (57P01-57P03), too many connections
 * (53300), and the two a retry exists for (40001, 40P01).
 */
const TRANSIENT_STATES = new Set([
    "57014",
    "57P01",
    "57P02",
    "57P03",
    "53300",
    "40001",
    "40P01",
]);

/** Socket-level failures `pg` passes up with Node's own error code. */
const TRANSIENT_ERRNOS = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "EHOSTUNREACH",
    "ENOTFOUND",
]);

/* `pg` and `pg-pool` raise these with no code at all. */
const TRANSIENT_MESSAGES = [
    "Connection terminated",
    "timeout exceeded when trying to connect",
    // A client whose connection already failed, asked for one more query.
    "is not queryable",
];

/**
 * Whether `err` says the database could not be reached or ran out of time,
 * rather than that the work itself is broken - the same work may well succeed
 * once it is back. Unknown errors are not transient.
 */
export function isTransientDatabaseError(err: unknown): boolean {
    const { code, message } = (err ?? {}) as {
        code?: unknown;
        message?: unknown;
    };

    if (typeof code === "string") {
        if (code.startsWith("08")) return true;
        if (TRANSIENT_STATES.has(code) || TRANSIENT_ERRNOS.has(code))
            return true;
    }

    return (
        typeof message === "string" &&
        TRANSIENT_MESSAGES.some((fragment) => message.includes(fragment))
    );
}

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
