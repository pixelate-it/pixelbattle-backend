/** Escapes `%`/`_`/the escape character itself for a Postgres `LIKE`/`ILIKE` pattern. */
export function escapeLike(raw: string): string {
    return raw.replace(/[\\%_]/g, "\\$&");
}
