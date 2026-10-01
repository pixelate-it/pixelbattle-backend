import { isIPv4, isIPv6 } from "node:net";
import { config } from "@core/config";

/**
 * The key every IP-keyed defence counts by - the HTTP tiers and ceiling, the
 * socket's connection cap, upgrade-attempt rate, message rate, lockout and
 * proof-of-work tier, the history-render budget.
 *
 * Not the address itself, because an IPv6 address does not name a client. A
 * subscriber is routed a whole prefix - a /64 at the very least, often a /56
 * or a /48 - and can source every request from a different address inside it
 * at no cost. Keyed by the full string, each of those was a stranger: a fresh
 * connection cap, a fresh lockout, the base proof-of-work price. Every per-IP
 * defence on the server was one `ip -6 addr add` away from not existing.
 * `replay.ts` already said as much and grew a global budget because of it;
 * nothing else had any answer at all.
 *
 * So an IPv6 address is cut to its first `config.security.ipv6KeyPrefix` bits
 * (64 by default: the smallest block anybody is routed, and on mobile networks
 * usually one device). IPv4 is left alone - one address there already is the
 * unit a client gets, CGNAT included, which the limits are sized for. An
 * IPv4-mapped IPv6 address (`::ffff:192.0.2.1`, what a dual-stack listener
 * reports for an IPv4 peer) is the IPv4 address it carries, so the same client
 * does not get two budgets depending on which stack it arrived over.
 *
 * Anything that is not an address at all - the socket's `"unknown"` fallback,
 * or a key this already produced - comes back unchanged, which also makes it
 * idempotent: a key read back from the lockout store can go through it again.
 *
 * Logs keep the full address (`getIpAddress`); only the counting is coarser.
 */
export function clientKey(
    address: string,
    prefix: number = config.security.ipv6KeyPrefix,
): string {
    const trimmed = address.trim();
    if (isIPv4(trimmed)) return trimmed;

    const hextets = parseIPv6(trimmed);
    if (!hextets) return trimmed;

    if (isIPv4Mapped(hextets))
        return [
            hextets[6]! >> 8,
            hextets[6]! & 0xff,
            hextets[7]! >> 8,
            hextets[7]! & 0xff,
        ].join(".");

    const masked = hextets.map((hextet, index) => {
        const bits = Math.min(16, Math.max(0, prefix - index * 16));
        return hextet & ((0xffff << (16 - bits)) & 0xffff);
    });

    return `${masked.map((hextet) => hextet.toString(16)).join(":")}/${prefix}`;
}

/* `::ffff:0:0/96`. */
const isIPv4Mapped = (hextets: number[]) =>
    hextets.slice(0, 5).every((hextet) => hextet === 0) &&
    hextets[5] === 0xffff;

/**
 * The eight 16-bit groups of an IPv6 address, or null if it is not one.
 *
 * Handles what a textual address can legally carry: `::` compression, a zone
 * index (`fe80::1%eth0`, dropped - it names an interface, not a host), and a
 * dotted IPv4 tail (`64:ff9b::192.0.2.1`).
 */
function parseIPv6(address: string): number[] | null {
    const zone = address.indexOf("%");
    let text = zone === -1 ? address : address.slice(0, zone);

    if (!isIPv6(text)) return null;

    const lastColon = text.lastIndexOf(":");
    const last = text.slice(lastColon + 1);
    if (last.includes(".")) {
        const octets = last.split(".").map(Number);
        text =
            text.slice(0, lastColon + 1) +
            ((octets[0]! << 8) | octets[1]!).toString(16) +
            ":" +
            ((octets[2]! << 8) | octets[3]!).toString(16);
    }

    const [head = "", tail] = text.split("::");
    const groups = (part: string) =>
        part === "" ? [] : part.split(":").map((group) => parseInt(group, 16));

    const front = groups(head);
    if (tail === undefined) return front.length === 8 ? front : null;

    const back = groups(tail);
    const zeros = 8 - front.length - back.length;
    if (zeros < 0) return null;

    return [...front, ...new Array<number>(zeros).fill(0), ...back];
}
