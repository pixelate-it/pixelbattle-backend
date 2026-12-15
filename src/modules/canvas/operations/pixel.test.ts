import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import type { AppSocket, SocketConnection } from "@core/websocket";
import { GameStatus } from "@modules/game/entity";
import { GameNotRunningError } from "@modules/game/errors.ws";
import type { BoundMode, GameMode } from "@modules/modes";
import { UserRole, type MongoUser } from "@modules/users";
import { UserNotFoundError } from "@modules/users/errors.ws";
import { Envelope } from "@proto";
import { TemporaryId } from "@utils";
import { pack } from "../coordinates";
import { placementCooldown } from "../cooldown";
import { CanvasService } from "../service";
import { pixel } from "./pixel.op";

/* Same private-constructor trick canvas.test.ts uses: the resize/placement
 * logic under test needs a bare instance, not the intervals and PNG cache
 * `CanvasService.create()` arms. */
const makeCanvas = (width: number, height: number) =>
    new (
        CanvasService as unknown as new (
            width: number,
            height: number,
            bitPP?: number,
        ) => CanvasService
    )(width, height);

/**
 * A mode with only the slots the test cares about - see compose.test.ts.
 *
 * `canvas` defaults to a stub that accepts anything: only the two
 * out-of-bounds-extra regression tests below need `ctx.canvas` to be the
 * real one under test, since `composePlacement` now bounds-checks an extra
 * against it directly.
 */
function mode(
    def: Partial<GameMode<unknown>>,
    canvas: { contains: (x: number, y: number) => boolean } = {
        contains: () => true,
    },
    onWarn?: (...args: unknown[]) => void,
): BoundMode {
    return {
        def: { id: "test", traits: [], ...def } as GameMode<unknown>,
        ctx: {
            config: {},
            game: {},
            canvas,
            log: { error: () => {}, warn: onWarn ?? (() => {}) },
        } as unknown as BoundMode["ctx"],
    };
}

/* A fresh id per test: `charge()` writes into the module-level
 * `placementCooldown` singleton keyed by user id, so reusing one id would
 * have a later test see an earlier test's cooldown. */
let nextUserId = 900_000_000n;
const makeUser = (): MongoUser => ({
    id: nextUserId++,
    username: "tester",
    tag: null,
    role: UserRole.User,
    badges: "0",
    avatar: null,
    banned: null,
});

/** Assembles just enough of `SocketConnection.app` for `pixel.handler`. */
function makeConnection(
    canvas: CanvasService,
    modes: unknown,
    user: MongoUser = makeUser(),
) {
    const warnings: unknown[] = [];

    const app = {
        game: {
            status: GameStatus.Running,
            cooldown: 15000,
            tagsEnabled: false,
        },
        canvas,
        modes,
        repository: {
            sessions: { findById: async () => ({ userId: user.id }) },
            users: { findById: async () => user },
        },
        publisher: { add: () => {} },
    } as unknown as FastifyInstance;

    const connection: SocketConnection = {
        app,
        user,
        auth: { sub: user.id.toString(), sid: "1" },
        ip: "127.0.0.1",
        address: "127.0.0.1",
        log: {
            info: () => {},
            warn: (...args: unknown[]) => warnings.push(args),
        } as unknown as SocketConnection["log"],
    };

    return { connection, warnings };
}

const socket: AppSocket = {
    readyState: 1,
    send: () => {},
    close: () => {},
};

describe("pixel handler", () => {
    test("an extension can only add to the charge sent in the correlated ACK", async () => {
        const canvas = makeCanvas(4, 4);
        const user = makeUser();
        const { connection } = makeConnection(canvas, undefined, user);
        const calls: number[] = [];
        connection.app.anticheat = {
            penalty(_id: bigint, _name: string, base: number) {
                calls.push(base);
                return 123;
            },
            createLive() {
                throw new Error("unexpected");
            },
            createSeason() {
                throw new Error("unexpected");
            },
            close() {},
        };
        const sent: (string | Uint8Array)[] = [];
        const place = () =>
            pixel.handler({
                message: {
                    id: 4,
                    client: { pixel: { x: 1, y: 1, color: 1 } },
                } as Parameters<typeof pixel.handler>[0]["message"],
                socket: { ...socket, send: (frame) => void sent.push(frame) },
                connection,
                tid: new TemporaryId(),
            });
        const before = Date.now();
        await place();
        const until = placementCooldown.get(user.id)!;
        expect(until).toBeGreaterThanOrEqual(before + 15123);
        expect(until).toBeLessThanOrEqual(Date.now() + 15123);
        const ack = Envelope.decode(sent[0] as Uint8Array);
        expect(ack.correlationId).toBe(4);
        expect(Number(ack.server?.cooldown?.until)).toBe(until);
        user.role = UserRole.Academy;
        await place();
        expect(calls).toEqual([15000]);
        expect(
            Envelope.decode(sent[1] as Uint8Array).server?.cooldown,
        ).toBeFalsy();
    });

    /* Regression: `expandPlacement` names a coordinate with nothing else
     * validating it, unlike the primary pixel checked against `contains`.
     * `CanvasService.setPixel`/`setColor` do not bounds-check - callers must,
     * per `restore`'s own doc comment - so writing an extra straight through
     * used to smear it into whatever the flat colour buffer's out-of-range
     * offset happened to land on, and record a `pixels` entry for a
     * coordinate the canvas doesn't cover. */
    test("drops an out-of-bounds extra pixel instead of writing it through", async () => {
        const canvas = makeCanvas(4, 4);
        let notified: ReadonlySet<number> | undefined;
        const modeWarnings: unknown[][] = [];

        const modes = {
            active: () => [
                mode(
                    {
                        expandPlacement: () => [
                            { x: 999, y: 999, color: 0x00ff00 },
                        ],
                    },
                    canvas,
                    (...args) => modeWarnings.push(args),
                ),
            ],
            notify: (ids: ReadonlySet<number>) => {
                notified = ids;
            },
        };

        const { connection } = makeConnection(canvas, modes);

        const message = {
            id: 1,
            client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
        } as unknown as Parameters<typeof pixel.handler>[0]["message"];

        await pixel.handler({
            message,
            socket,
            connection,
            tid: new TemporaryId(),
        });

        // The primary, in-bounds pixel landed as normal.
        expect(canvas.getColor(1, 1)).toBe(0xff0000);

        // The out-of-bounds extra was dropped, not written anywhere.
        expect(canvas.pixels.size).toBe(1);
        expect(canvas.getPixel(999, 999)).toBeUndefined();

        // Modes were only told about the coordinate that was actually written.
        expect(notified).toEqual(new Set([pack(1, 1)]));

        // The drop is observable, not silent - composePlacement logs it
        // against the mode that produced it.
        expect(modeWarnings).toHaveLength(1);
    });

    test("keeps an in-bounds extra pixel", async () => {
        const canvas = makeCanvas(4, 4);

        const modes = {
            active: () => [
                mode(
                    {
                        expandPlacement: () => [
                            { x: 2, y: 2, color: 0x00ff00 },
                        ],
                    },
                    canvas,
                ),
            ],
            notify: () => {},
        };

        const { connection, warnings } = makeConnection(canvas, modes);

        const message = {
            id: 1,
            client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
        } as unknown as Parameters<typeof pixel.handler>[0]["message"];

        await pixel.handler({
            message,
            socket,
            connection,
            tid: new TemporaryId(),
        });

        expect(canvas.getColor(1, 1)).toBe(0xff0000);
        expect(canvas.getColor(2, 2)).toBe(0x00ff00);
        expect(canvas.pixels.size).toBe(2);
        expect(warnings).toHaveLength(0);
    });

    /* Regression: the session and user lookups inside `authorize()` do not
     * depend on each other's result, but used to run one after the other -
     * so a client spamming placements while on cooldown paid two sequential
     * repository round-trips per rejected placement instead of one round of
     * both at once. Proven here without timers: both fakes record when they
     * are *called*, before either resolves, so the old sequential code (which
     * only calls `users.findById` after `sessions.findById` has resolved)
     * would leave this array with just `["session"]` at the point checked. */
    test("authorize()'s two lookups are issued together, not one after the other", async () => {
        const canvas = makeCanvas(4, 4);
        const user = makeUser();
        const calls: string[] = [];

        let resolveSession!: (v: { userId: bigint }) => void;
        let resolveUser!: (v: MongoUser) => void;
        const sessionPromise = new Promise<{ userId: bigint }>((res) => {
            resolveSession = res;
        });
        const userPromise = new Promise<MongoUser>((res) => {
            resolveUser = res;
        });

        const app = {
            game: {
                status: GameStatus.Running,
                cooldown: 15000,
                tagsEnabled: false,
            },
            canvas,
            modes: undefined,
            repository: {
                sessions: {
                    findById: () => {
                        calls.push("session");
                        return sessionPromise;
                    },
                },
                users: {
                    findById: () => {
                        calls.push("user");
                        return userPromise;
                    },
                },
            },
            publisher: { add: () => {} },
        } as unknown as FastifyInstance;

        const connection: SocketConnection = {
            app,
            user,
            auth: { sub: user.id.toString(), sid: "1" },
            ip: "127.0.0.1",
            address: "127.0.0.1",
            log: {
                info: () => {},
                warn: () => {},
            } as unknown as SocketConnection["log"],
        };

        const message = {
            id: 1,
            client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
        } as unknown as Parameters<typeof pixel.handler>[0]["message"];

        const handled = pixel.handler({
            message,
            socket,
            connection,
            tid: new TemporaryId(),
        });

        // Both fired synchronously before either lookup has answered.
        expect(calls).toEqual(["session", "user"]);

        resolveSession({ userId: user.id });
        resolveUser(user);
        await handled;

        expect(canvas.getColor(1, 1)).toBe(0xff0000);
    });

    /* Regression: firing both lookups together must not couple their
     * *failures* together. Before `authorize()` used `Promise.all`, a
     * `users`-table hiccup happening to land alongside an unrelated revoked
     * session would reject with the users-table error instead of the clean
     * `UserNotFoundError` a revoked session always produced when the lookups
     * ran sequentially - the sequential code never even called
     * `users.findById` once the session came back revoked. */
    test("a users-table failure does not leak through a revoked session", async () => {
        const canvas = makeCanvas(4, 4);
        const user = makeUser();
        const otherUser = makeUser();

        const app = {
            game: {
                status: GameStatus.Running,
                cooldown: 15000,
                tagsEnabled: false,
            },
            canvas,
            modes: undefined,
            repository: {
                sessions: {
                    // Resolves, but names a different account - the
                    // "revoked" shape `authorize()` checks for.
                    findById: async () => ({ userId: otherUser.id }),
                },
                users: {
                    findById: async () => {
                        throw new Error("users-table hiccup");
                    },
                },
            },
            publisher: { add: () => {} },
        } as unknown as FastifyInstance;

        const connection: SocketConnection = {
            app,
            user,
            auth: { sub: user.id.toString(), sid: "1" },
            ip: "127.0.0.1",
            address: "127.0.0.1",
            log: {
                info: () => {},
                warn: () => {},
            } as unknown as SocketConnection["log"],
        };

        const message = {
            id: 1,
            client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
        } as unknown as Parameters<typeof pixel.handler>[0]["message"];

        await expect(
            pixel.handler({
                message,
                socket,
                connection,
                tid: new TemporaryId(),
            }),
        ).rejects.toBeInstanceOf(UserNotFoundError);
    });

    /* Regression: the status was read once, before authorize()'s database
     * round trip, and a season ending inside that round trip let the
     * placement onto the canvas anyway - acked and broadcast, but after the
     * recording was sealed, so the next flush dropped it. */
    describe("a season ending while authorize() is awaiting", () => {
        async function placeWhile(
            during: (
                game: { status: GameStatus },
                recording: { writable: boolean },
            ) => void,
        ) {
            const canvas = makeCanvas(4, 4);
            const recording = { writable: true };
            canvas.recording =
                recording as unknown as CanvasService["recording"];

            const { connection } = makeConnection(canvas, undefined);
            const game = connection.app.game as { status: GameStatus };

            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const user = connection.user!;
            (
                connection.app.repository as unknown as Record<string, unknown>
            ).sessions = {
                findById: async () => {
                    await gate;
                    return { userId: user.id };
                },
            };

            let acks = 0;
            const message = {
                id: 1,
                client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
            } as unknown as Parameters<typeof pixel.handler>[0]["message"];

            const handled = pixel.handler({
                message,
                socket: { ...socket, send: () => void acks++ },
                connection,
                tid: new TemporaryId(),
            });

            during(game, recording);
            release();

            const outcome = await handled.then(
                () => null,
                (err: unknown) => err,
            );

            return { outcome, acks, painted: canvas.pixels.size };
        }

        test("refuses once the status has flipped", async () => {
            const { outcome, acks, painted } = await placeWhile((game) => {
                game.status = GameStatus.Ended;
            });

            expect(outcome).toBeInstanceOf(GameNotRunningError);
            expect(acks).toBe(0);
            expect(painted).toBe(0);
        });

        test("refuses once the recording is sealing, before the status flips", async () => {
            const { outcome, acks, painted } = await placeWhile(
                (_game, recording) => {
                    recording.writable = false;
                },
            );

            expect(outcome).toBeInstanceOf(GameNotRunningError);
            expect(acks).toBe(0);
            expect(painted).toBe(0);
        });

        test("places as usual when nothing changed", async () => {
            const { outcome, acks, painted } = await placeWhile(() => {});

            expect(outcome).toBeNull();
            expect(acks).toBe(1);
            expect(painted).toBe(1);
        });
    });

    /* Regression: staff skipped only the *charge*, so a deadline armed while
     * they were still a player held them back for up to one more window
     * after a promotion, and the ack handed that deadline back to show. */
    test("a player promoted mid-cooldown places at once, and is told of none", async () => {
        const user = makeUser();
        placementCooldown.set(user.id, 60_000);
        user.role = UserRole.Academy;

        const canvas = makeCanvas(4, 4);
        const { connection } = makeConnection(canvas, undefined, user);

        const sent: (string | Uint8Array)[] = [];
        const message = {
            id: 1,
            client: { pixel: { x: 1, y: 1, color: 0xff0000 } },
        } as unknown as Parameters<typeof pixel.handler>[0]["message"];

        await pixel.handler({
            message,
            socket: { ...socket, send: (frame) => void sent.push(frame) },
            connection,
            tid: new TemporaryId(),
        });

        expect(canvas.pixels.size).toBe(1);
        expect(
            Envelope.decode(sent[0] as Uint8Array).server?.cooldown,
        ).toBeFalsy();
    });
});
