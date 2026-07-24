import type { FastifyRequest } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import type { Envelope } from "@proto";
import type { TemporaryId } from "@utils";

export type WebSocketOperationContext = {
    socket: WebSocket;
    request: FastifyRequest;
    message: Envelope;
    tid: TemporaryId;
};

export type WebSocketOperationHandler = (
    ctx: WebSocketOperationContext,
) => Promise<void>;

export type WebSocketOperation = {
    payload: string;
    handler: WebSocketOperationHandler;
};

export type WebSocketOperationsMap = Map<string, WebSocketOperationHandler>;
