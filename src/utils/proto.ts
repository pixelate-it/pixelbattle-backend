import Long from "long";

/**
 * A protobuf 64-bit field as a bigint, or null when it was absent.
 *
 * Here rather than in a module because it is about the wire format and nothing
 * else: protobufjs hands back a `Long` for a 64-bit field, a plain `number` when
 * the generated code was built with `--force-number`, and `undefined`/`null` for
 * one that was never set. Every reader of a 64-bit field has to collapse those
 * three into one type, and `canvas/record.ts` and `canvas/reader.ts` each used to
 * carry a byte-for-byte copy of this doing it.
 *
 * Note `0` comes back as `0n`, not null. This decodes a number; it does not
 * decide what the number means. A field where zero means "nobody" - an author id
 * on a pixel a moderator fill or a mode release wrote - needs that rule stated
 * where the field is read, which is why `canvas/rollback.ts` keeps its own
 * `toBig` and `stats/aggregate.ts` its explicit `NONE` sentinel. Those are
 * domain rules about one field, not decoding, and folding them in here would
 * quietly apply "0 is nobody" to a checksum or a pixel count.
 */
export const fromLong = (
    value: Long | number | null | undefined,
): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return BigInt(value);
    return value.toBigInt();
};

/**
 * A bigint as a protobuf 64-bit field, or `undefined` when there is nothing to
 * write.
 *
 * The exact inverse of `fromLong`, and here for the same reason: it is about the
 * wire format rather than about any one message. `undefined` and not `Long.ZERO`
 * for an absent value, because a protobuf field with implicit presence encodes
 * zero as no bytes at all - so writing zero and writing nothing are the same
 * file, and saying `undefined` is saying what is meant.
 *
 * Unsigned is the caller's call: a `Long` has a signedness flag, and a field
 * that fills all 64 bits (`Footer.canvas_checksum`, an xxHash64) has to be built
 * with `Long.fromBigInt(value, true)` directly or half its range round-trips
 * negative.
 */
export const toLong = (value: bigint | null | undefined): Long | undefined =>
    value != null ? Long.fromBigInt(value) : undefined;
