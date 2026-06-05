import { create, toBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@proto";
import type { OperationOptions } from "@core/app";

export const ping: OperationOptions = {
    payload: "ping",
    async handler(data, socket, request) {
        if (data.payload.case !== "client") return;
        const clientMessage = data.payload.value;

        if (clientMessage.msg.case !== "ping") return;
        const pingData = clientMessage.msg.value;

        const receiverReceiveTime = BigInt(Date.now());

        const message = toBinary(
            EnvelopeSchema,
            create(EnvelopeSchema, {
                id: request.temporaryid.nextId,
                timestamp: BigInt(Date.now()),
                correlationId: data.id,
                payload: {
                    case: "server",
                    value: {
                        msg: {
                            case: "pong",
                            value: {
                                senderSendTime: pingData.senderSendTime,
                                receiverReceiveTime,
                                receiverSendTime: BigInt(Date.now())
                            }
                        }
                    }
                }
            })
        );

        socket.send(message);
    }
};
