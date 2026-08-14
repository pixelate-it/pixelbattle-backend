import { clients } from "@core/websocket/clients";
import { metrics } from "./metrics";
import { SOCKET_OPEN, type AppSocket } from "@core/websocket/types";

/**
 * Where a broadcast frame actually goes.
 *
 * One method, taking one frame for everybody, because that is the whole of
 * what a transport has to be able to do - and deliberately no per-client
 * variant: a frame built per socket is the one thing a native topic publish
 * cannot express, and nothing needs it since placements started going out in
 * batches (`PlacementPublisher`). The ack that used to want it is a unicast
 * `socket.send` now.
 */
export interface Fanout {
    /** Sends one frame to every connected client. */
    publish(frame: Uint8Array<ArrayBufferLike>): void;
}

/**
 * The fanout any socket library can do: walk the connections and write to each.
 *
 * This is what the server ran on until the transport moved, and what it costs
 * is the whole of BENCHMARKS.md §8 - ~11.5 µs per client per frame, which put
 * the ceiling at roughly 3000 players (§9). It stays as the default so that a
 * frame sent before the transport has registered itself still goes somewhere,
 * and so a test can watch the loop without standing up a server.
 */
export const socketFanout: Fanout = {
    publish(frame) {
        const startedAt = performance.now();

        for (const client of clients.all) {
            if (client.readyState !== SOCKET_OPEN) continue;

            client.send(frame);

            metrics.ws.framesSent.inc();
            metrics.ws.bytesSent.inc(frame.length);
        }

        metrics.ws.fanoutSeconds.observe(
            (performance.now() - startedAt) / 1000,
        );
    },
};

let current: Fanout = socketFanout;

/**
 * Points every future broadcast at a different transport.
 *
 * The seam exists so that swapping the socket library is a registration rather
 * than a rewrite of every caller, and so that a test can watch what was sent
 * without standing up sockets at all.
 */
export function setFanout(next: Fanout) {
    current = next;
}

/** Sends a message to every connected client. */
export function broadcast(message: Uint8Array<ArrayBufferLike>) {
    current.publish(message);
}

export type { AppSocket };
