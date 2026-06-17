import { Envelope } from "@proto";
import type { OperationOptions } from "@core/app";

export const ping: OperationOptions = {
    payload: "ping",
    async handler(data, socket, request) {
        if (data.payload !== "client") return;
        if (!data.client) return;
        const clientMessage = data.client;

        if (clientMessage.msg !== "ping") return;
        if (!clientMessage.ping) return;
        const pingData = clientMessage.ping;

        const receiverReceiveTime = Date.now();

        const message = Envelope.encode({
            id: request.temporaryid.nextId,
            timestamp: Date.now(),
            correlationId: data.id,
            server: {
                pong: {
                    senderSendTime: pingData.senderSendTime,
                    receiverReceiveTime,
                    receiverSendTime: Date.now()
                }
            }
        }).finish();

        socket.send(message);
    }
};
