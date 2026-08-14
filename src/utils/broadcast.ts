import { clients } from "@core/app";
import { config } from "@core/config";
import { SocketCloseCode } from "@protocol";
import { metrics } from "./metrics";
import { SOCKET_OPEN, type AppSocket } from "@core/app/types";
import type { WebSocket } from "@fastify/websocket";

/**
 * How far behind a socket was when it was dropped for backpressure.
 *
 * The fanout has no logger and no address to log against, and the close
 * handler in `core/app/websocket.ts` has both - so the number rides here from
 * one to the other. A `WeakMap` because the key is the socket itself and the
 * entry should die with it.
 */
export const backpressureDrops = new WeakMap<AppSocket, number>();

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
 * The fanout every socket library can do: walk the connections and write to
 * each one.
 *
 * This is what runs out first at scale - ~11.5 µs per client per frame, see
 * BENCHMARKS.md §8 and §9 - and it is the reason `Fanout` is an interface at
 * all.
 */
export const socketFanout: Fanout = {
    publish(frame) {
        const startedAt = performance.now();

        for (const socket of clients.all) {
            /* The one place that needs more of a socket than `AppSocket` says:
             * `bufferedAmount` is how ws spells its outbound queue, and this
             * fanout is the ws one. Bun's server answers the same question
             * through its own config - see the transport plan. */
            const client = socket as WebSocket;

            if (client.readyState !== SOCKET_OPEN) continue;

            /* Deleting the current entry of a Set mid-iteration is safe, and
             * the close handler's delete lands later anyway - this does not
             * need a copy of the set. */
            if (
                client.bufferedAmount >
                config.security.websocket.maxBufferedBytes
            ) {
                backpressureDrops.set(client, client.bufferedAmount);
                metrics.ws.backpressureDrops.inc();
                client.close(SocketCloseCode.SERVICE_RESTART);
                continue;
            }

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
