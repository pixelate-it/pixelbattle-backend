import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { clients } from "@core/websocket";
import { broadcast, setFanout, socketFanout } from "./broadcast";

const OPEN = 1;
const CLOSING = 2;

/** The three things a fanout touches on a socket, and nothing else. */
function socket({ readyState = OPEN } = {}) {
    const sent: Uint8Array[] = [];

    return {
        readyState,
        sent,
        send(message: Uint8Array) {
            sent.push(message);
        },
        close() {},
    };
}

/** `clients.all` is module state shared with the transport. */
function connect(...sockets: ReturnType<typeof socket>[]) {
    for (const one of sockets) clients.all.add(one as never);
    return sockets;
}

const frame = new Uint8Array([1, 2, 3]);

beforeEach(() => clients.all.clear());
// Module state: a test that swaps it must not leave it swapped.
afterEach(() => setFanout(socketFanout));

describe("broadcast", () => {
    it("sends one frame to every open socket", () => {
        const [a, b] = connect(socket(), socket());

        broadcast(frame);

        expect(a.sent).toEqual([frame]);
        expect(b.sent).toEqual([frame]);
    });

    it("skips a socket that is not open", () => {
        const [closing] = connect(socket({ readyState: CLOSING }));

        broadcast(frame);

        expect(closing.sent).toEqual([]);
    });

    /* The seam the transport swap rides on: callers keep calling broadcast(),
     * and what a frame is written to is a registration. In production that
     * registration is the server's native topic publish, which has no sockets
     * to walk at all. */
    it("goes wherever the installed fanout says", () => {
        const [client] = connect(socket());
        const elsewhere: Uint8Array[] = [];

        setFanout({ publish: (sent) => void elsewhere.push(sent) });
        broadcast(frame);

        expect(elsewhere).toEqual([frame]);
        expect(client.sent).toEqual([]);

        setFanout(socketFanout);
        broadcast(frame);

        expect(client.sent).toEqual([frame]);
    });
});
