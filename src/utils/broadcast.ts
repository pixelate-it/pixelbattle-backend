import { clients } from "@core/app";
import type { WebSocket } from "@fastify/websocket";

export function broadcast(
    message:
        | Uint8Array<ArrayBufferLike>
        | ((client?: WebSocket) => Uint8Array<ArrayBufferLike>),
) {
    for (const client of clients.all) {
        if (client.readyState !== client.OPEN) continue;
        client.send(typeof message === "function" ? message(client) : message);
    }
}
