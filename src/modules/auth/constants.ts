import { config } from "@core/config";
import type { CookieSerializeOptions } from "@fastify/cookie";
import { threadCpuUsage } from "process";

const isProd = process.env.NODE_ENV === "production";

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
    sameSite: isProd ? "lax" : "lax"
};

export const accessTokenParameters: CookieSerializeOptions = {
    ...baseOptions,
    maxAge: 60 * 15
};

export const refreshTokenParameters: CookieSerializeOptions = {
    ...baseOptions,
    path: "/auth",
    maxAge: 60 * 60 * 24 * 30
};
