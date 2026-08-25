import type { FastifyRequest } from "fastify";

/**
 * The address every IP-keyed defence is keyed by - the lockout, the connection
 * cap, the proof-of-work tier.
 *
 * `cf-connecting-ip` is believed because the only way in is the tunnel that
 * sets it; see AGENTS.md on the ingress assumption.
 *
 * The falsy-then-index shape it used to have was not quite honest. A duplicated
 * header arrives as an array, an **empty array is truthy**, and `[0]` on one is
 * `undefined` - so this could return `undefined` from behind a `string`
 * signature, and every one of those defences would key on it. Node's parser
 * does not produce an empty array in practice, which is why it never bit;
 * falling through to `request.ip` costs nothing and stops the type lying.
 */
export const getIpAddress = (request: FastifyRequest): string => {
    const header = request.headers["cf-connecting-ip"];
    const address = Array.isArray(header) ? header[0] : header;

    return address || request.ip;
};

/**
 * The same address, off a plain `Headers`.
 *
 * The socket does not arrive as a `FastifyRequest` any more, but the trust
 * story is unchanged: `cf-connecting-ip` is believed because the only way in
 * is the tunnel that sets it (see AGENTS.md on the ingress assumption).
 */
export const ipFromHeaders = (headers: Headers, fallback: string): string =>
    headers.get("cf-connecting-ip") ?? fallback;
