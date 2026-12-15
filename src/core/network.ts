import { intEnv } from "./env";

function publicOrigin(
    name: string,
    value: string | undefined,
    localPort?: number,
) {
    const raw = value?.trim() || (localPort && `http://localhost:${localPort}`);
    const url = raw && URL.parse(raw);
    if (
        !url ||
        !["http:", "https:"].includes(url.protocol) ||
        url.href !== url.origin + "/"
    )
        throw new Error(`${name} must be an HTTP(S) origin without a path`);
    return url;
}

function cookieDomain(hostname: string, value?: string) {
    // Existing deployments without COOKIE_DOMAIN share cookies across subdomains.
    // An explicitly empty value always selects host-only cookies.
    if (value !== undefined) return value.trim() || undefined;
    const parts = hostname.split(".");
    if (parts.length > 2 && !/^\d+$/.test(parts.at(-1)!))
        return "." + parts.slice(-2).join(".");
}

export function networkConfig(env: Record<string, string | undefined>) {
    const listenPort = intEnv("LISTEN_PORT", env.LISTEN_PORT, 8080, 1, 65535);
    const socketPort = intEnv("SOCKET_PORT", env.SOCKET_PORT, 4080, 1, 65535);
    if (listenPort === socketPort)
        throw new Error("LISTEN_PORT and SOCKET_PORT must be different");

    // Public origins behind a proxy are independent of local listener ports.
    const local = env.NODE_ENV === "development" || env.NODE_ENV === "test";
    const backend = publicOrigin(
        "BACKEND_URL",
        env.BACKEND_URL,
        local ? listenPort : undefined,
    );
    const frontend = publicOrigin(
        "FRONTEND_URL",
        env.FRONTEND_URL,
        local
            ? intEnv("FRONTEND_PORT", env.FRONTEND_PORT, 9001, 1, 65535)
            : undefined,
    );
    return {
        listenPort,
        socketPort,
        frontend,
        backend,
        cookieDomain: cookieDomain(backend.hostname, env.COOKIE_DOMAIN),
    };
}
