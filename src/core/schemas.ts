/** The largest value a Postgres `bigint` holds, which every id column is. */
export const BIGINT_MAX = "9223372036854775807";

/**
 * A pattern for decimal strings without a leading zero, `minDigits` long or
 * more, that are no greater than `max` - spelled out digit by digit, since a
 * JSON schema cannot compare numbers it receives as strings.
 *
 * For each position of `max`: its prefix so far, a smaller digit there, then
 * anything. Plus every shorter length, and `max` itself.
 */
export function notAbovePattern(max: string, minDigits: number): string {
    const branches: string[] = [];

    if (minDigits < max.length)
        branches.push(`[1-9][0-9]{${minDigits - 1},${max.length - 2}}`);

    for (let i = 0; i < max.length; i++) {
        const digit = Number(max[i]);
        const lowest = i === 0 ? 1 : 0;
        if (digit <= lowest) continue;

        const rest = max.length - i - 1;
        branches.push(
            `${max.slice(0, i)}[${lowest}-${digit - 1}]` +
                (rest ? `[0-9]{${rest}}` : ""),
        );
    }

    branches.push(max);

    return `^(?:${branches.join("|")})$`;
}

/**
 * A snowflake id as it arrives in a path, query or body: a decimal string a
 * `bigint` column can hold.
 *
 * Every route used to spell this out as `maxLength: 20`, and a `bigint` holds
 * 19 digits and not even all of those - so an over-long id passed validation
 * and was refused by the database instead, as a 500. The bound belongs here,
 * before the request reaches anything.
 */
export const SNOWFLAKE_PARAM = {
    type: "string",
    minLength: 16,
    maxLength: BIGINT_MAX.length,
    pattern: notAbovePattern(BIGINT_MAX, 16),
} as const;
