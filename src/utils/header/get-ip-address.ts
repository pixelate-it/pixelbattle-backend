import type { FastifyRequest } from "fastify";
import { config } from "@core/config";
import { clientKey } from "./client-key";

/** Enable only when the tunnel overwrites this header on every ingress path. */
export const getIpAddress = (request: FastifyRequest): string => {
    if (!config.trustCloudflare) return request.ip;
    const header = request.headers["cf-connecting-ip"];
    return (Array.isArray(header) ? header[0] : header) || request.ip;
};

/** HTTP limits and socket limits use the same address policy and IPv6 grouping. */
export const getClientKey = (request: FastifyRequest): string =>
    clientKey(getIpAddress(request));

export const ipFromHeaders = (headers: Headers, fallback: string): string =>
    (config.trustCloudflare && headers.get("cf-connecting-ip")) || fallback;
