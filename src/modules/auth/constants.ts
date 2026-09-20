import { config } from "@core/config";
import type { CookieSerializeOptions } from "@fastify/cookie";

export const isProd = config.isProd;

const hostnameParts = config.backend.hostname.split(".");
const sharedDomain =
    hostnameParts.length > 2
        ? `.${hostnameParts.slice(-2).join(".")}`
        : undefined;

const baseOptions: CookieSerializeOptions = {
    domain: sharedDomain,
    path: "/",
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "lax" : "lax",
};

export const accessTokenParameters: CookieSerializeOptions = {
    ...baseOptions,
    // Seconds here, milliseconds in config - see its own note on why the
    // conversion lives at the call sites.
    maxAge: config.security.jwt.accessTokenTtlMs / 1000,
};

export const refreshTokenParameters: CookieSerializeOptions = {
    ...baseOptions,
    path: "/auth",
    maxAge: 60 * 60 * 24 * 30,
};
