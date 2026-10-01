import { describe, expect, test } from "bun:test";
import { config } from "@core/config";
import { clientKey } from "./client-key";

describe("clientKey", () => {
    test("leaves an IPv4 address as it is", () => {
        expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
    });

    test("is 64 bits by default", () => {
        expect(config.security.ipv6KeyPrefix).toBe(64);
    });

    test("cuts an IPv6 address to its /64", () => {
        expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe(
            "2001:db8:1:2:0:0:0:0/64",
        );
    });

    test("gives every address in one /64 the same key", () => {
        const keys = new Set(
            [
                "2001:db8:1:2::1",
                "2001:db8:1:2::ffff",
                "2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd",
                "2001:DB8:1:2:FFFF:FFFF:FFFF:FFFF",
            ].map((address) => clientKey(address)),
        );

        expect([...keys]).toEqual(["2001:db8:1:2:0:0:0:0/64"]);
    });

    test("keeps neighbouring /64s apart", () => {
        expect(clientKey("2001:db8:1:2::1")).not.toBe(
            clientKey("2001:db8:1:3::1"),
        );
    });

    test("expands :: compression wherever it sits", () => {
        expect(clientKey("::1")).toBe("0:0:0:0:0:0:0:0/64");
        expect(clientKey("2001:db8::")).toBe("2001:db8:0:0:0:0:0:0/64");
        expect(clientKey("2001::7:8:9:a:b")).toBe("2001:0:0:7:0:0:0:0/64");
    });

    test("drops a zone index", () => {
        expect(clientKey("fe80::1%eth0")).toBe("fe80:0:0:0:0:0:0:0/64");
    });

    test("reads a dotted IPv4 tail", () => {
        expect(clientKey("64:ff9b::192.0.2.1", 128)).toBe(
            "64:ff9b:0:0:0:0:c000:201/128",
        );
    });

    test("unwraps an IPv4-mapped address to the IPv4 it carries", () => {
        expect(clientKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
        expect(clientKey("::ffff:cb00:7107")).toBe("203.0.113.7");
    });

    test("masks inside a group for a prefix that is not a multiple of 16", () => {
        expect(clientKey("2001:db8:12ff::1", 40)).toBe(
            "2001:db8:1200:0:0:0:0:0/40",
        );
        // A /56: only the fourth group's top byte counts.
        expect(clientKey("2001:db8:1:2::1", 56)).toBe(
            clientKey("2001:db8:1:ff::9", 56),
        );
        expect(clientKey("2001:db8:1:2::1", 56)).not.toBe(
            clientKey("2001:db8:1:100::1", 56),
        );
    });

    test("keeps the whole address at /128", () => {
        expect(clientKey("2001:db8::1", 128)).toBe("2001:db8:0:0:0:0:0:1/128");
    });

    test("passes anything that is not an address through unchanged", () => {
        expect(clientKey("unknown")).toBe("unknown");
        expect(clientKey("")).toBe("");
    });

    test("is idempotent, so a stored key can go through it again", () => {
        const key = clientKey("2001:db8:1:2::1");
        expect(clientKey(key)).toBe(key);
    });

    test("ignores surrounding whitespace", () => {
        expect(clientKey(" 203.0.113.7 ")).toBe("203.0.113.7");
    });
});
