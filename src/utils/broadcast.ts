import { clients } from "@core/app";
import { config } from "@core/config";
import { SocketCloseCode } from "@protocol";
import { metrics } from "./metrics";
import type { WebSocket } from "@fastify/websocket";

/**
 * How far behind a socket was when it was dropped for backpressure.
 *
 * `broadcast()` has no logger and no address to log against, and the close
 * handler in `core/app/websocket.ts` has both - so the number rides here from
 * one to the other. A `WeakMap` because the key is the socket itself and the
 * entry should die with it.
 */
export const backpressureDrops = new WeakMap<WebSocket, number>();

/**
 * Sends a message to every connected client.
 *
 * A socket that has fallen `maxBufferedBytes` behind is closed instead of
 * written to. Skipping the write alone would leave it desynced in silence -
 * missing pixels forever with nothing to tell it so - whereas a close is a
 * reconnect, and a reconnect refetches the canvas. `SERVICE_RESTART` because
 * that is already the code the frontend reconnects on without surfacing an
 * error, which is exactly the behaviour a client this far behind wants; the
 * server's log is where the two cases are told apart, not the client.
 */
export function broadcast(
    message:
        | Uint8Array<ArrayBufferLike>
        | ((client?: WebSocket) => Uint8Array<ArrayBufferLike>),
) {
    const startedAt = performance.now();

    for (const client of clients.all) {
        if (client.readyState !== client.OPEN) continue;

        /* Deleting the current entry of a Set mid-iteration is safe, and the
         * close handler's delete lands later anyway - this does not need a
         * copy of the set. */
        if (
            client.bufferedAmount > config.security.websocket.maxBufferedBytes
        ) {
            backpressureDrops.set(client, client.bufferedAmount);
            metrics.ws.backpressureDrops.inc();
            client.close(SocketCloseCode.SERVICE_RESTART);
            continue;
        }

        const frame = typeof message === "function" ? message(client) : message;

        client.send(frame);

        metrics.ws.framesSent.inc();
        metrics.ws.bytesSent.inc(frame.length);
    }

    metrics.ws.fanoutSeconds.observe((performance.now() - startedAt) / 1000);
}
