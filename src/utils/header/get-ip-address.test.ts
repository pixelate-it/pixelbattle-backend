import { afterEach, expect, test } from "bun:test";
import { config } from "@core/config";
import { getIpAddress, ipFromHeaders } from "./get-ip-address";

const original = config.trustCloudflare;
afterEach(() => {
    config.trustCloudflare = original;
});

test("direct connections use the peer address on both listeners", () => {
    const headers = { "cf-connecting-ip": "192.0.2.1" };
    const ip = "192.0.2.2";
    for (const trusted of [false, true]) {
        config.trustCloudflare = trusted;
        const expected = trusted ? headers["cf-connecting-ip"] : ip;
        expect(getIpAddress({ headers, ip } as never)).toBe(expected);
        expect(ipFromHeaders(new Headers(headers), ip)).toBe(expected);
        expect(getIpAddress({ headers: {}, ip } as never)).toBe(ip);
        expect(ipFromHeaders(new Headers(), ip)).toBe(ip);
    }
});
