import { describe, it, expect, beforeEach, setSystemTime } from "bun:test";
import { config } from "@core/config";
import { Envelope } from "@proto";
import {
    acquireIpSlot,
    computeDifficulty,
    handleEnvelope,
    createSocketState,
    ipConnectionCount,
    releaseIpSlot,
    type SocketState,
} from "./lifecycle";
import type { AppSocket, WebSocketOperationsMap } from "./types";

const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
} as never;

/** The three things the lifecycle asks of a socket, and a record of what it did. */
function socket() {
    const sent: Uint8Array[] = [];
    const closed: { code?: number; reason?: string }[] = [];

    const it: AppSocket & { sent: typeof sent; closed: typeof closed } = {
        readyState: 1,
        sent,
        closed,
        send: (data) => void sent.push(data as Uint8Array),
        close: (code, reason) => void closed.push({ code, reason }),
    };

    return it;
}

let dispatched: string[] = [];

const operations: WebSocketOperationsMap = new Map([
    [
        "ping",
        async () => {
            dispatched.push("ping");
        },
    ],
]);

/* A fresh IP per call by default, not a shared literal: `handleEnvelope` now
 * feeds a module-level `ipState` map's per-address `SlidingRate`, which
 * survives past a `releaseIpSlot` (see IP_STATE_IDLE_MS) rather than
 * resetting - a shared default would accumulate hits across every test in
 * this file that reaches the rate check, silently inching toward
 * `maxMessagesPerSecondPerIp` on nothing but test-suite growth. Still inside
 * RFC 5737's TEST-NET-3, same as the literal this replaces. */
let nextDefaultIp = 1;
function state(ip = `203.0.113.${nextDefaultIp++}`): SocketState {
    const one = createSocketState({
        app: {} as never,
        user: null,
        auth: null,
        ip,
        log,
    });
    // Past the handshake: these tests are about what a solved socket may send.
    one.solved = true;
    return one;
}

const frame = (message: Record<string, unknown>) =>
    Envelope.encode(message as never).finish();

beforeEach(() => {
    dispatched = [];
});

describe("handleEnvelope", () => {
    it("dispatches a well-formed envelope", async () => {
        const ws = socket();
        const one = state();

        const settled = handleEnvelope(
            ws,
            one,
            operations,
            frame({
                id: 1,
                timestamp: Date.now(),
                client: { ping: { senderSendTime: Date.now() } },
            }),
            true,
        );

        /* Operations are queued behind the connection's own queue rather than
         * fired standalone (see SocketState.pending), so a well-formed
         * envelope no longer dispatches synchronously - awaiting it here
         * also keeps this test's dispatch from leaking into the next one. */
        await settled;

        expect(dispatched).toEqual(["ping"]);
        expect(ws.closed).toEqual([]);
    });

    /* The regression this file exists for. `timestamp` is an int64, so
     * protobufjs hands back a `Long` object - truthy even at zero - and the
     * guard that read `!message.timestamp` never fired. An envelope with no
     * timestamp was accepted, and the clock telemetry then reported every one
     * of them as a client fifty-six years behind. */
    it("refuses an envelope carrying no timestamp", () => {
        const ws = socket();

        handleEnvelope(
            ws,
            state(),
            operations,
            frame({ id: 1, client: { ping: { senderSendTime: Date.now() } } }),
            true,
        );

        expect(dispatched).toEqual([]);
        expect(ws.closed).toEqual([{ code: 1003, reason: undefined }]);
    });

    it("refuses a timestamp of zero, which is the same absence on the wire", () => {
        const ws = socket();

        handleEnvelope(
            ws,
            state(),
            operations,
            frame({
                id: 1,
                timestamp: 0,
                client: { ping: { senderSendTime: Date.now() } },
            }),
            true,
        );

        expect(ws.closed).toEqual([{ code: 1003, reason: undefined }]);
    });

    it("refuses a text frame", () => {
        const ws = socket();

        handleEnvelope(ws, state(), operations, new Uint8Array(16), false);

        expect(ws.closed).toEqual([{ code: 1003, reason: undefined }]);
    });

    it("refuses a frame outside the size bounds", () => {
        const small = socket();
        handleEnvelope(small, state(), operations, new Uint8Array(4), true);
        expect(small.closed).toEqual([{ code: 1007, reason: undefined }]);

        const large = socket();
        handleEnvelope(large, state(), operations, new Uint8Array(300), true);
        expect(large.closed).toEqual([{ code: 1007, reason: undefined }]);
    });

    it("refuses an envelope shaped like something the server would send", () => {
        const ws = socket();

        handleEnvelope(
            ws,
            state(),
            operations,
            frame({
                id: 1,
                timestamp: Date.now(),
                server: { state: { online: 5 } },
            }),
            true,
        );

        expect(dispatched).toEqual([]);
        expect(ws.closed).toEqual([{ code: 1003, reason: undefined }]);
    });

    it("refuses an operation it does not know", () => {
        const ws = socket();

        handleEnvelope(
            ws,
            state(),
            operations,
            frame({
                id: 1,
                timestamp: Date.now(),
                client: { pixel: { id: 1, color: 0 } },
            }),
            true,
        );

        expect(dispatched).toEqual([]);
        expect(ws.closed).toEqual([{ code: 1003, reason: undefined }]);
    });

    it("closes on a burst past the per-second cap", () => {
        const ws = socket();
        const one = state();

        for (let i = 0; i < 40; i++)
            handleEnvelope(
                ws,
                one,
                operations,
                frame({
                    id: 1,
                    timestamp: Date.now(),
                    client: { ping: { senderSendTime: Date.now() } },
                }),
                true,
            );

        expect(ws.closed.at(-1)).toEqual({ code: 1008, reason: "rate limit" });
    });

    /* Regression: a fixed 1000ms reset let a client send the full allowance
     * right before the boundary and again right after, doubling the intended
     * rate in a couple of milliseconds. The sliding estimate weighs the
     * previous window's count against how much of it still overlaps the
     * trailing second, so the second burst is refused instead. */
    it("does not let a burst double across the per-second window boundary", () => {
        const ip = "198.51.100.10";
        // Bucket-aligned, so `BASE - 1` and `BASE + 1` land in adjacent buckets.
        const BASE = 1_700_000_000_000;

        try {
            setSystemTime(BASE - 1);

            const ws = socket();
            const one = state(ip);
            const ping = () =>
                handleEnvelope(
                    ws,
                    one,
                    operations,
                    frame({
                        id: 1,
                        timestamp: Date.now(),
                        client: { ping: { senderSendTime: Date.now() } },
                    }),
                    true,
                );

            for (
                let i = 0;
                i < config.security.websocket.maxMessagesPerSecond;
                i++
            )
                ping();
            expect(ws.closed).toEqual([]);

            setSystemTime(BASE + 1);
            ping();

            expect(ws.closed.at(-1)).toEqual({
                code: 1008,
                reason: "rate limit",
            });
        } finally {
            setSystemTime();
        }
    });

    /* Regression: `maxMessagesPerSecond` bounds one connection, but
     * `maxConnectionsPerIp` defaults to 200 - without an aggregate check, one
     * address holding many sockets multiplies its effective throughput by
     * however many it opens. Every connection here stays under its own
     * per-connection cap; only the address-wide total is exhausted. */
    it("bounds aggregate throughput across many connections from one IP", () => {
        const ip = "198.51.100.11";
        const perConnectionCap = config.security.websocket.maxMessagesPerSecond;
        const perIpCap = config.security.websocket.maxMessagesPerSecondPerIp;

        const connections = Array.from({ length: 6 }, () => ({
            ws: socket(),
            state: state(ip),
            sent: 0,
        }));

        const ping = (c: (typeof connections)[number]) => {
            handleEnvelope(
                c.ws,
                c.state,
                operations,
                frame({
                    id: 1,
                    timestamp: Date.now(),
                    client: { ping: { senderSendTime: Date.now() } },
                }),
                true,
            );
            c.sent++;
        };

        let limited: (typeof connections)[number] | undefined;
        outer: for (let round = 0; round < perConnectionCap; round++) {
            for (const c of connections) {
                ping(c);
                if (c.ws.closed.some((x) => x.reason === "rate limit")) {
                    limited = c;
                    break outer;
                }
            }
        }

        expect(limited).toBeDefined();
        expect(connections.reduce((sum, c) => sum + c.sent, 0)).toBeGreaterThan(
            perIpCap,
        );
        // Proof this was the aggregate limit, not the per-connection one: the
        // connection that got closed never sent more than its own cap allows.
        expect(limited!.sent).toBeLessThanOrEqual(perConnectionCap);
    });

    /* Regression: `releaseIpSlot` used to delete the whole per-IP entry -
     * `messageRate` included - the instant an address' connection count hit
     * zero, so a full disconnect+reconnect handed the address a brand new
     * `SlidingRate` and its aggregate budget back at full. An address could
     * spend most of `maxMessagesPerSecondPerIp`, close every socket, reopen
     * one, and keep going - never once tripping the limit, so never once
     * recording a strike either. The fix keeps the entry (and its rate
     * history) alive past zero connections; this proves a reconnecting
     * address still carries its own recent history instead of starting over. */
    it("does not reset an address' aggregate rate when it disconnects and reconnects", () => {
        const ip = "198.51.100.13";
        const perConnectionCap = config.security.websocket.maxMessagesPerSecond;
        const perIpCap = config.security.websocket.maxMessagesPerSecondPerIp;

        // Spend most of the IP's budget across enough connections that no
        // single one gets near its own per-connection cap.
        const spenders = Array.from({ length: 5 }, () => ({
            ws: socket(),
            state: state(ip),
        }));
        const spend = Math.floor(perIpCap * 0.9);
        for (let i = 0; i < spend; i++) {
            const c = spenders[i % spenders.length]!;
            handleEnvelope(
                c.ws,
                c.state,
                operations,
                frame({
                    id: 1,
                    timestamp: Date.now(),
                    client: { ping: { senderSendTime: Date.now() } },
                }),
                true,
            );
        }
        expect(spenders.every((c) => c.ws.closed.length === 0)).toBe(true);

        // Every connection from this address closes - a full disconnect.
        for (let i = 0; i < spenders.length; i++) releaseIpSlot(ip);

        // It reconnects with one brand new socket and keeps sending.
        acquireIpSlot(ip);
        const reconnected = { ws: socket(), state: state(ip) };
        let closedForRate = false;
        for (let i = 0; i < perConnectionCap; i++) {
            handleEnvelope(
                reconnected.ws,
                reconnected.state,
                operations,
                frame({
                    id: 1,
                    timestamp: Date.now(),
                    client: { ping: { senderSendTime: Date.now() } },
                }),
                true,
            );
            if (reconnected.ws.closed.some((x) => x.reason === "rate limit")) {
                closedForRate = true;
                break;
            }
        }
        releaseIpSlot(ip);

        // Had the reconnect reset the aggregate counter, this connection
        // would have had the whole per-IP budget to itself and never hit
        // the limit within its own (smaller) per-connection cap.
        expect(closedForRate).toBe(true);
    });
});

describe("computeDifficulty", () => {
    /* Regression: `createSocketState` used to be the only place this ran,
     * inside `fetch()` - before `admit()`'s `acquireIpSlot` (which only runs
     * later, in `open()`) had reserved this connection's own slot. A burst
     * from one IP mostly read the pre-burst count and priced itself at the
     * base difficulty instead of the escalated one this many concurrent
     * connections is meant to trigger. `computeDifficulty` is now called
     * again in `open()`, after the slot exists - this pins the signal it
     * relies on. */
    it("prices a connection by the slot count that has actually been reserved", () => {
        const ip = "198.51.100.12";
        expect(ipConnectionCount(ip)).toBe(0);

        const connection = {
            app: {} as never,
            user: null,
            auth: null,
            ip,
            log,
        };
        expect(computeDifficulty(connection)).toBe(
            config.security.pow.baseDifficulty,
        );

        for (
            let i = 0;
            i < config.security.pow.highLoadIpConnectionThreshold;
            i++
        )
            acquireIpSlot(ip);

        try {
            expect(computeDifficulty(connection)).toBe(
                config.security.pow.baseDifficulty + 1,
            );
        } finally {
            for (
                let i = 0;
                i < config.security.pow.highLoadIpConnectionThreshold;
                i++
            )
                releaseIpSlot(ip);
        }
    });
});
