import { describe, it, expect, beforeEach } from "bun:test";
import { clients } from "@core/websocket";
import { Envelope } from "@proto";
import { pack } from "./coordinates";
import { BROADCAST_CHUNK } from "./types";
import { PlacementPublisher } from "./publisher";
import type { CanvasService } from "./service";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One connected client, recording what the publisher sent it. */
function listener() {
    const sent: Uint8Array[] = [];

    const socket = {
        OPEN: 1,
        readyState: 1,
        bufferedAmount: 0,
        send: (message: Uint8Array) => sent.push(message),
        close: () => {},
    };

    clients.all.add(socket as never);

    return {
        /** Every batch received, as arrays of `[x, color]` - see `key`. */
        batches: () =>
            sent.map((message) =>
                (Envelope.decode(message).server?.batch?.pixels ?? []).map(
                    (pixel) => [pixel.x, pixel.color],
                ),
            ),
        frames: () => sent.length,
    };
}

/* Every pixel in this suite sits on row 0, so one number names it throughout -
 * what the publisher actually holds is the packed key, which is private to the
 * process and nothing here is asserting about. */
const key = (x: number) => pack(x, 0);

/** Stands in for CanvasService: the publisher only ever asks it for colours. */
function canvas(colors = new Map<number, number>()) {
    return {
        set: (x: number, color: number) => colors.set(x, color),
        service: {
            getColor: (x: number) => colors.get(x) ?? 0xffffff,
        } as unknown as CanvasService,
    };
}

beforeEach(() => clients.all.clear());

describe("PlacementPublisher", () => {
    it("sends one pixel once, however many times it was placed on", () => {
        const client = listener();
        const board = canvas();
        board.set(7, 0xff0000);

        const publisher = new PlacementPublisher(board.service, 1000);
        publisher.add(key(7));
        publisher.add(key(7));
        publisher.flush();

        expect(client.batches().at(-1)).toEqual([[7, 0xff0000]]);
    });

    /* The reason `pending` holds ids rather than colours: two placements onto
     * one pixel inside a tick have to collapse to what is on the canvas, not
     * to whichever of them was queued first. */
    it("takes the colour from the canvas at flush time", () => {
        const client = listener();
        const board = canvas();

        const publisher = new PlacementPublisher(board.service, 1000);

        board.set(7, 0xff0000);
        publisher.add(key(7));
        board.set(7, 0x0000ff); // someone painted over it inside the same tick
        publisher.add(key(7));

        publisher.flush();

        expect(client.batches().at(-1)).toEqual([[7, 0x0000ff]]);
    });

    it("sends nothing at all when nothing was placed", () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 1000);

        publisher.flush();
        publisher.flush();

        expect(client.frames()).toBe(0);
    });

    it("empties the queue, so a second flush repeats nothing", () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 1000);

        publisher.add(key(1));
        publisher.flush();
        publisher.flush();

        expect(client.frames()).toBe(1);
    });

    it("splits a queue larger than BROADCAST_CHUNK across frames", () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 1000);

        for (let x = 0; x < BROADCAST_CHUNK + 2; x++) publisher.add(key(x));
        publisher.flush();

        const batches = client.batches();
        expect(batches).toHaveLength(3);
        // The very first add went out on its own, on the leading edge.
        expect(batches[0]).toEqual([[0, 0xffffff]]);
        expect(batches[1]).toHaveLength(BROADCAST_CHUNK);
        expect(batches[2]).toHaveLength(1);
    });

    /* What a new season needs: pixels queued for artwork that has just been
     * blanked must not reach anybody. */
    it("clear() drops the queue without sending it", () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 1000);

        publisher.add(key(1)); // leading edge, already gone
        publisher.add(key(2));
        publisher.clear();
        publisher.flush();

        expect(client.batches()).toEqual([[[1, 0xffffff]]]);
    });

    /* A contract() cuts the canvas synchronously, but the publisher's own
     * queue is a separate object `reframe()` knows nothing about - without
     * prune(), flush() would still ask the shrunk canvas for a colour at a
     * coordinate it no longer covers. */
    it("prune() drops a queued pixel the canvas no longer covers", () => {
        const client = listener();
        const inside = new Set([1]);

        const publisher = new PlacementPublisher(
            {
                getColor: () => 0xff0000,
                contains: (x: number) => inside.has(x),
            } as unknown as CanvasService,
            1000,
        );

        publisher.add(key(1)); // leading edge, already sent
        publisher.add(key(2)); // queued, but the canvas no longer covers it
        publisher.prune();
        publisher.flush();

        expect(client.batches()).toEqual([[[1, 0xff0000]]]);
    });

    it("reports through the logger when a flush outruns its own window", () => {
        listener();
        const warned: string[] = [];

        const publisher = new PlacementPublisher(
            {
                getColor: () => {
                    const until = Date.now() + 3;
                    while (Date.now() < until);
                    return 0xffffff;
                },
            } as unknown as CanvasService,
            1,
        );
        publisher.logger = {
            warn: (_: unknown, message: string) => warned.push(message),
        } as never;

        publisher.add(key(1));
        publisher.flush();

        expect(warned).toContain("canvas.fanout_behind");
    });
});

describe("PlacementPublisher throttling", () => {
    /* The whole reason this is a throttle and not an interval: a canvas nobody
     * is racing on pays no latency at all, so there is no need for a
     * "batch only past N players" threshold. */
    it("sends the first pixel of a quiet canvas straight away", () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 50);

        publisher.add(key(1));

        expect(client.batches()).toEqual([[[1, 0xffffff]]]);
    });

    it("collects what arrives inside the window into one later frame", async () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 30);

        publisher.add(key(1)); // leading edge, goes out at once
        publisher.add(key(2));
        publisher.add(key(3));

        expect(client.frames()).toBe(1);

        await sleep(60);

        const batches = client.batches();
        expect(batches).toHaveLength(2);
        expect(batches[1]).toEqual([
            [2, 0xffffff],
            [3, 0xffffff],
        ]);
    });

    /* The retry used to re-arm the throttle from inside the call the throttle
     * was making, and es-toolkit clears its pending call after that returns:
     * a batch failing on a quiet canvas's leading edge waited for somebody
     * else to paint. */
    it("retries a failed leading-edge send on its own", async () => {
        const sent: Uint8Array[] = [];
        let failed = false;
        const socket = {
            OPEN: 1,
            readyState: 1,
            bufferedAmount: 0,
            send: (message: Uint8Array) => {
                if (!failed) {
                    failed = true;
                    throw new Error("transport hiccup");
                }
                sent.push(message);
            },
            close: () => {},
        };
        clients.all.add(socket as never);

        const publisher = new PlacementPublisher(canvas().service, 30);
        publisher.add(key(1));

        await sleep(90);

        expect(publisher.size).toBe(0);
        expect(sent).toHaveLength(1);
    });

    it("clear() also cancels a flush the window still owes", async () => {
        const client = listener();
        const publisher = new PlacementPublisher(canvas().service, 30);

        publisher.add(key(1));
        publisher.add(key(2));
        publisher.clear();

        await sleep(60);

        expect(client.frames()).toBe(1); // the leading one, and nothing after
    });
});
