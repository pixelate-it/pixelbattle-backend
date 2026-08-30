/**
 * Stringifies a value bound for a JSONB column.
 *
 * `pg` does not stringify a bound array/object parameter itself - it
 * serializes it as a Postgres *array* literal instead (`[]` becomes `{}`),
 * which a jsonb column then happily accepts as valid JSON, just the wrong
 * JSON. Confirmed the hard way, on `games.modes`: it shipped as a plain
 * alias, passed every verification this migration could do without a live
 * Postgres connection, and only surfaced once a real `pg` connection actually
 * ran the write and read it back as `{}` instead of `[]`. Every JSONB column
 * write goes through this (or `toJsonbOrNull`) rather than a local
 * `JSON.stringify`, so there's one place remembering the shape instead of one
 * per call site.
 */
export function toJsonb<T>(value: T): string {
    return JSON.stringify(value);
}

/** `toJsonb`, but for a nullable JSONB column - `null`/`undefined` stay `null` rather than becoming the string `"null"`. */
export function toJsonbOrNull<T>(value: T | null | undefined): string | null {
    return value == null ? null : JSON.stringify(value);
}
