import { describe, expect, test } from "bun:test";
import { networkConfig } from "./network";

const dev = { NODE_ENV: "development" };
const proxy = {
    NODE_ENV: "production",
    BACKEND_URL: "https://api.game.example",
    FRONTEND_URL: "https://game.example",
};

describe("network configuration", () => {
    test("local public URLs follow port overrides", () => {
        const config = networkConfig({
            ...dev,
            LISTEN_PORT: "8190",
            FRONTEND_PORT: "9100",
        });
        expect(config.backend.origin).toBe("http://localhost:8190");
        expect(config.frontend.origin).toBe("http://localhost:9100");
        expect(config.socketPort).toBe(4080);
    });

    test("both listeners validate the entire port and refuse collisions", () => {
        const config = networkConfig({
            ...dev,
            LISTEN_PORT: "9000abc",
            SOCKET_PORT: "65536",
        });
        expect(config.listenPort).toBe(8080);
        expect(config.socketPort).toBe(4080);
        expect(() => networkConfig({ ...dev, SOCKET_PORT: "8080" })).toThrow(
            "different",
        );
    });

    test("production needs explicit origins, independently of listener ports", () => {
        expect(
            networkConfig({ ...proxy, LISTEN_PORT: "8190" }).backend.origin,
        ).toBe(proxy.BACKEND_URL);
        expect(() => networkConfig({ NODE_ENV: "production" })).toThrow(
            "BACKEND_URL",
        );
        for (const url of [
            "https://user@example.com",
            "https://example.com/path",
            "file:///tmp",
        ])
            expect(() =>
                networkConfig({ ...proxy, FRONTEND_URL: url }),
            ).toThrow("FRONTEND_URL");
    });

    test("preserves explicit, host-only and legacy cookie settings", () => {
        expect(networkConfig(proxy).cookieDomain).toBe(".game.example");
        expect(
            networkConfig({ ...proxy, COOKIE_DOMAIN: "" }).cookieDomain,
        ).toBeUndefined();
        expect(
            networkConfig({ ...proxy, COOKIE_DOMAIN: " api.game.example " })
                .cookieDomain,
        ).toBe("api.game.example");
        expect(
            networkConfig({ ...dev, BACKEND_URL: "http://127.0.0.1" })
                .cookieDomain,
        ).toBeUndefined();
    });
});
