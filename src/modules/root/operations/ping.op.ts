import { Envelope } from "@proto";
import type { WebSocketOperation } from "@core/websocket";

export const ping: WebSocketOperation = {
    payload: "ping",
    async handler({ message, socket, tid }) {
        const receiverReceiveTime = Date.now();

        const { ping } = message.client!;
        if (!ping) return;

        const pong = Envelope.encode({
            id: tid.nextId,
            timestamp: Date.now(),
            correlationId: message.id,
            server: {
                pong: {
                    senderSendTime: ping.senderSendTime,
                    receiverReceiveTime,
                    receiverSendTime: Date.now(),
                },
            },
        }).finish();

        socket.send(pong);
    },
};
