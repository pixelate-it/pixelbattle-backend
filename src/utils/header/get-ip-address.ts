import type { FastifyRequest } from "fastify";
import { clientKey } from "./client-key";

/**
 * The address a request came from - what a log line records. Never a key to
 * count by: an IPv6 address is one of a whole routed prefix, so every IP-keyed
 * defence counts by `getClientKey` instead (see `clientKey`).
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

/** What every IP-keyed limit on an HTTP request counts by - see `clientKey`. */
export const getClientKey = (request: FastifyRequest): string =>
    clientKey(getIpAddress(request));

/**
 * The same address, off a plain `Headers`.
 *
 * The socket does not arrive as a `FastifyRequest` any more, but the trust
 * story is unchanged: `cf-connecting-ip` is believed because the only way in
 * is the tunnel that sets it (see AGENTS.md on the ingress assumption).
 */
export const ipFromHeaders = (headers: Headers, fallback: string): string =>
    headers.get("cf-connecting-ip") ?? fallback;
