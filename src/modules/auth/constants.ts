import { config } from "@core/config";
import type { CookieSerializeOptions } from "@fastify/cookie";

export const isProd = config.isProd;

const hostnameParts = config.backend.hostname.split(".");
const legacyDomain =
    hostnameParts.length > 2
        ? `.${hostnameParts.slice(-2).join(".")}`
        : undefined;

const baseOptions: CookieSerializeOptions = {
    // Omitted on existing deployments. A blank value selects host-only cookies.
    domain:
        config.cookieDomain === undefined
            ? legacyDomain
            : config.cookieDomain.trim() || undefined,
    path: "/",
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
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
