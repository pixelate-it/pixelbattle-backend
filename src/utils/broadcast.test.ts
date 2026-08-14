import { describe, it, expect, beforeEach } from "bun:test";
import { clients } from "@core/app";
import { config } from "@core/config";
import { SocketCloseCode } from "@protocol";
import { backpressureDrops, broadcast } from "./broadcast";

const OPEN = 1;
const CLOSING = 2;

/** The three things `broadcast()` touches on a socket, and nothing else. */
function socket({ readyState = OPEN, bufferedAmount = 0 } = {}) {
    const sent: Uint8Array[] = [];
    const closed: number[] = [];

    return {
        OPEN,
        readyState,
        bufferedAmount,
        sent,
        closed,
        send(message: Uint8Array) {
            sent.push(message);
        },
        close(code: number) {
            closed.push(code);
            this.readyState = CLOSING;
        },
    };
}

/** `clients.all` is module state shared with the websocket plugin. */
function connect(...sockets: ReturnType<typeof socket>[]) {
    for (const one of sockets) clients.all.add(one as never);
    return sockets;
}

const frame = new Uint8Array([1, 2, 3]);
const limit = config.security.websocket.maxBufferedBytes;

beforeEach(() => clients.all.clear());

describe("broadcast", () => {
    it("sends one frame to every open socket", () => {
        const [a, b] = connect(socket(), socket());

        broadcast(frame);

        expect(a.sent).toEqual([frame]);
        expect(b.sent).toEqual([frame]);
    });

    it("builds a per-client frame when given a function", () => {
        const [a, b] = connect(socket(), socket());
        const mine = new Uint8Array([9]);

        broadcast((client) => (client === (a as never) ? mine : frame));

        expect(a.sent).toEqual([mine]);
        expect(b.sent).toEqual([frame]);
    });

    it("skips a socket that is not open", () => {
        const [closing] = connect(socket({ readyState: CLOSING }));

        broadcast(frame);

        expect(closing.sent).toEqual([]);
        expect(closing.closed).toEqual([]);
    });

    it("drops a socket past the buffered limit instead of writing to it", () => {
        const [slow] = connect(socket({ bufferedAmount: limit + 1 }));

        broadcast(frame);

        expect(slow.sent).toEqual([]);
        expect(slow.closed).toEqual([SocketCloseCode.SERVICE_RESTART]);
    });

    /* The limit is a ceiling, not a target: a socket sitting exactly on it has
     * not fallen behind it. */
    it("keeps a socket sitting exactly on the limit", () => {
        const [full] = connect(socket({ bufferedAmount: limit }));

        broadcast(frame);

        expect(full.sent).toEqual([frame]);
        expect(full.closed).toEqual([]);
    });

    it("records how far behind a dropped socket was, for the close handler", () => {
        const [slow] = connect(socket({ bufferedAmount: limit + 4096 }));

        broadcast(frame);

        expect(backpressureDrops.get(slow as never)).toBe(limit + 4096);
    });

    /* Dropping one socket must not cost the others their frame - the drop
     * happens mid-iteration over the same Set the close handler deletes from. */
    it("carries on past a dropped socket", () => {
        const [before, slow, after] = connect(
            socket(),
            socket({ bufferedAmount: limit + 1 }),
            socket(),
        );

        broadcast(frame);

        expect(before.sent).toEqual([frame]);
        expect(slow.sent).toEqual([]);
        expect(after.sent).toEqual([frame]);
    });
});
