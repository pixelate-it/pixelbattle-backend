import { describe, it, expect, beforeEach } from "bun:test";
import { Envelope } from "@proto";
import {
    handleEnvelope,
    createSocketState,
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

function state(): SocketState {
    const one = createSocketState({
        app: {} as never,
        user: null,
        auth: null,
        ip: "203.0.113.1",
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

        /* Operations are chained onto the connection's own queue rather than
         * fired standalone (see SocketState.pending), so a well-formed
         * envelope no longer dispatches synchronously - awaiting it here
         * also keeps this test's dispatch from leaking into the next one. */
        await one.pending;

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
});
