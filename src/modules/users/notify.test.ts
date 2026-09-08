import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { clients } from "@core/websocket";
import type { AppSocket } from "@core/websocket";
import { SocketCloseCode } from "@protocol";
import { Envelope } from "@proto";
import { notifyRoleChange } from "./notify";
import { UserRole } from "./entity";

const PLAYER = 123n;

/** The three things this touches on a socket: what it sent, and how it closed. */
function socket({ readyState = 1 } = {}) {
    const sent: Uint8Array[] = [];
    const closed: { code?: number; reason?: string }[] = [];

    const one: AppSocket & {
        sent: typeof sent;
        closed: typeof closed;
    } = {
        readyState,
        sent,
        closed,
        send: (data) => void sent.push(data as Uint8Array),
        close: (code, reason) => void closed.push({ code, reason }),
    };

    return one;
}

/** The `UserState` a frame carries, read back off the wire. */
const userState = (frame: Uint8Array) => Envelope.decode(frame).server!.user!;

beforeEach(() => clients.auth.clear());
afterEach(() => clients.auth.clear());

describe("notifyRoleChange", () => {
    it("announces the new role", () => {
        const ws = socket();
        clients.auth.set(PLAYER, ws);

        notifyRoleChange(PLAYER, UserRole.Moderator);

        expect(ws.sent).toHaveLength(1);
        expect(userState(ws.sent[0]!).role).toBe(UserRole.Moderator);
    });

    /* SocketConnection.user is fixed at the upgrade, so this socket is still
     * running with whatever role it connected with - the wire message alone
     * would only ever update what the client shows. Closing with
     * SERVICE_RESTART is what makes the reconnect re-read the row this just
     * wrote, the same benign code session rotation already uses. */
    it("closes the socket with the benign restart code, not a violation one", () => {
        const ws = socket();
        clients.auth.set(PLAYER, ws);

        notifyRoleChange(PLAYER, UserRole.User);

        expect(ws.closed).toHaveLength(1);
        expect(ws.closed[0]!.code).toBe(SocketCloseCode.SERVICE_RESTART);
    });

    it("says nothing to a socket that is not open", () => {
        const ws = socket({ readyState: 2 });
        clients.auth.set(PLAYER, ws);

        notifyRoleChange(PLAYER, UserRole.Admin);

        expect(ws.sent).toEqual([]);
        expect(ws.closed).toEqual([]);
    });

    it("says nothing about a player who is not connected", () => {
        expect(() =>
            notifyRoleChange(PLAYER, UserRole.Admin),
        ).not.toThrow();
    });
});
