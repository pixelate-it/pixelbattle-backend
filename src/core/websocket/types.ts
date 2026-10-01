import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { MongoUser } from "@modules/users";
import type { Envelope } from "@proto";
import type { TemporaryId } from "@utils";

/** `WebSocket.OPEN`, spelled once rather than read off whichever socket. */
export const SOCKET_OPEN = 1;

/**
 * The whole of what this app asks a socket to be.
 *
 * Deliberately three members: every socket library has them, so an operation
 * written against this survives the library underneath it changing. Anything
 * richer - topics, per-socket data, buffered byte counts - belongs to the
 * transport and stays in `plugin.ts`.
 */
export interface AppSocket {
    readonly readyState: number;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
}

/** The verified JWT payload, as `bindUser` and the socket handshake read it. */
export interface AuthPayload {
    sub: string;
    sid: string;
}

/**
 * Everything an operation needs to know about the connection it is answering.
 *
 * This used to be the `FastifyRequest` itself, which tied every operation to
 * the HTTP request that opened the socket - and therefore to the socket being
 * opened by Fastify at all. Named fields instead, so the transport can be
 * swapped without the operations noticing.
 *
 * `user` and `auth` are **fixed at the upgrade** and nullable with it: a
 * connection that opened with an expired cookie is unauthenticated for its
 * whole life however fresh the cookie becomes afterwards, which is what
 * `CLIENT_REAUTH` exists to let the client fix.
 */
export interface SocketConnection {
    /** For the decorators: repository, canvas, game, modes, stats, publisher. */
    app: FastifyInstance;
    user: MongoUser | null;
    auth: AuthPayload | null;
    /**
     * What every per-IP defence on this connection counts by - the slot cap,
     * the attempt and message rates, the lockout, the proof-of-work tier.
     * `clientKey(address)`: the address itself for IPv4, its routed prefix for
     * IPv6, since any address inside that prefix is the same client.
     */
    ip: string;
    /** The address the connection came from, for log lines only. */
    address: string;
    log: FastifyBaseLogger;
}

export type WebSocketOperationContext = {
    socket: AppSocket;
    connection: SocketConnection;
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
