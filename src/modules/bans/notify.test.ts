import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { clients } from "@core/websocket";
import type { AppSocket } from "@core/websocket";
import { Envelope } from "@proto";
import { notifyBanChange } from "./notify";

const PLAYER = 123n;

/** The two things this touches on a socket, and a record of what it sent. */
function socket({ readyState = 1 } = {}) {
    const sent: Uint8Array[] = [];

    const one: AppSocket & { sent: typeof sent } = {
        readyState,
        sent,
        send: (data) => void sent.push(data as Uint8Array),
        close: () => {},
    };

    return one;
}

/** The `UserState` a frame carries, read back off the wire. */
const userState = (frame: Uint8Array) => Envelope.decode(frame).server!.user!;

beforeEach(() => clients.auth.clear());
/* `clients` is process-wide state shared with the transport, and `onlineCount`
 * is literally `clients.auth.size` - so a socket left in it here is a player
 * this server reports as online for the rest of the run. Cleaned up after, not
 * only before, for the same reason broadcast.test.ts puts its fanout back. */
afterEach(() => clients.auth.clear());

describe("notifyBanChange", () => {
    it("announces a ban by its id", () => {
        const ws = socket();
        clients.auth.set(PLAYER, ws);

        notifyBanChange(PLAYER, 456n);

        expect(ws.sent).toHaveLength(1);
        expect(Number(userState(ws.sent[0]!).banned)).toBe(456);
    });

    /* The regression this file exists for. `banned` is `optional uint64`, so
     * absent and zero are different messages, and the client tells them apart
     * on purpose: absent is "not mentioned" (the same UserState carries only a
     * cooldown on connect, and reading that as an unban would clear a real ban
     * on every reconnect), zero is "the ban you had is over".
     *
     * DELETE /bans/:id used to send an empty UserState, which is not a smaller
     * message but no message: the client's handler returned early and the
     * player stayed banned in their own UI until they happened to reload.
     * Expiry, which sent zero, worked - the two paths had drifted. */
    it("announces a lift with an explicit zero rather than an absent field", () => {
        const ws = socket();
        clients.auth.set(PLAYER, ws);

        notifyBanChange(PLAYER, null);

        const state = userState(ws.sent[0]!);

        expect(state.banned).not.toBeNull();
        expect(Number(state.banned)).toBe(0);
    });

    it("says nothing to a socket that is not open", () => {
        const ws = socket({ readyState: 2 });
        clients.auth.set(PLAYER, ws);

        notifyBanChange(PLAYER, null);

        expect(ws.sent).toEqual([]);
    });

    it("says nothing about a player who is not connected", () => {
        expect(() => notifyBanChange(PLAYER, null)).not.toThrow();
    });
});
