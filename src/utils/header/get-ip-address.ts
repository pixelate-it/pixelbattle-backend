import type { FastifyRequest } from "fastify";

export const getIpAddress = (request: FastifyRequest): string => {
    return request.headers["cf-connecting-ip"]
        ? Array.isArray(request.headers["cf-connecting-ip"])
            ? request.headers["cf-connecting-ip"][0]
            : request.headers["cf-connecting-ip"]
        : request.ip;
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
