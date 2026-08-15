import { describe, expect, test } from "bun:test";
import { CanvasService } from "./service";
import { anchorOffset, type CanvasAnchor } from "./types";
import { pack } from "./coordinates";

/* CanvasService.create() arms two intervals and renders a PNG; the resize
 * logic itself needs none of that, so tests drive a bare instance through the
 * private constructor. */
const makeCanvas = (width: number, height: number) =>
    new (
        CanvasService as unknown as new (
            width: number,
            height: number,
            bitPP?: number,
        ) => CanvasService
    )(width, height);

describe("anchorOffset", () => {
    const from = { width: 10, height: 10 };
    const to = { width: 20, height: 30 };

    test.each<[CanvasAnchor, number, number]>([
        ["top-left", 0, 0],
        ["top-right", 10, 0],
        ["bottom-left", 0, 20],
        ["bottom-right", 10, 20],
        ["center", 5, 10],
    ])("places %s at (%i, %i)", (anchor, x, y) => {
        expect(anchorOffset(anchor, from, to)).toEqual({ x, y });
    });

    test("floors an odd centre rather than landing between pixels", () => {
        expect(
            anchorOffset(
                "center",
                { width: 10, height: 10 },
                {
                    width: 15,
                    height: 15,
                },
            ),
        ).toEqual({ x: 2, y: 2 });
    });

    test("never returns a negative offset for a non-growing axis", () => {
        expect(
            anchorOffset(
                "bottom-right",
                { width: 10, height: 10 },
                {
                    width: 4,
                    height: 4,
                },
            ),
        ).toEqual({ x: 0, y: 0 });
    });
});

/* Fixed so the remapped placedAt can be asserted exactly rather than against a
 * live clock. */
const PLACED_AT = 1_700_000_000_000;

describe("CanvasService.resize", () => {
    /* One red pixel at (1, 1) of a 4x4 canvas, with author/tag metadata so the
     * pixel map is covered alongside the color buffer. */
    const seeded = () => {
        const canvas = makeCanvas(4, 4);

        canvas.setPixel(
            { x: 1, y: 1, color: 0xff0000, author: 7n, tag: 9n },
            PLACED_AT,
        );

        return canvas;
    };

    /* The heart of the coordinate change, and the inversion of what this suite
     * used to assert: the artwork does **not** move. It used to be re-addressed
     * to a new local (x, y) under every anchor but top-left, which is what the
     * origin existed to undo. Now the canvas grows around a pixel that keeps
     * the coordinate it was painted at, whichever way it grew. */
    test.each<CanvasAnchor>([
        "top-left",
        "top-right",
        "bottom-left",
        "bottom-right",
        "center",
    ])("leaves artwork where it was painted when anchored %s", (anchor) => {
        const canvas = seeded();
        canvas.resize(8, 6, anchor);

        expect(canvas.width).toBe(8);
        expect(canvas.height).toBe(6);

        expect(canvas.getColor(1, 1)).toBe(0xff0000);
        expect(canvas.getPixel(pack(1, 1))).toEqual({
            x: 1,
            y: 1,
            author: 7n,
            tag: 9n,
            placedAt: PLACED_AT,
        });
    });

    /* Blank is now the *absence* of an entry rather than an entry saying
     * nothing - the seeding that used to create one per addressable id was
     * 99% of a resize. On the canvas that means the same thing: white, nobody's,
     * never placed. */
    test("leaves the new area blank and unowned", () => {
        const canvas = seeded();
        canvas.resize(8, 6, "top-left");

        const px = 7;
        const py = 5;
        const id = pack(px, py);

        expect(canvas.contains(px, py)).toBe(true);
        expect(canvas.getColor(px, py)).toBe(0xffffff);
        expect(canvas.getPixel(id)).toBeUndefined();
    });

    test("carries only the pixels somebody painted", () => {
        const canvas = seeded();
        const painted = canvas.pixels.size;

        canvas.resize(80, 60, "center");

        // Not 4,800 entries for a canvas of that many addressable ids.
        expect(canvas.pixels.size).toBe(painted);
    });

    test("keeps every pre-existing pixel addressable after the remap", () => {
        const canvas = makeCanvas(3, 2);

        // Distinct color per pixel so a mis-mapped row is unmissable.
        for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 3; x++) {
                canvas.setPixel({
                    x,
                    y,
                    color: (x + 1) * 0x010000 + (y + 1),
                    author: null,
                    tag: null,
                });
            }
        }

        canvas.resize(5, 4, "center");

        for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 3; x++) {
                const px = x + 1;
        const py = y + 1;
        const id = pack(px, py);
                expect(canvas.getColor(px, py)).toBe((x + 1) * 0x010000 + (y + 1));
            }
        }
    });

    test("refuses to shrink on either axis", () => {
        expect(() => makeCanvas(4, 4).resize(2, 4, "top-left")).toThrow(
            RangeError,
        );
        expect(() => makeCanvas(4, 4).resize(4, 2, "top-left")).toThrow(
            RangeError,
        );
    });

    test("is a no-op at the same size", () => {
        const canvas = seeded();
        const before = pack(1, 1);

        expect(canvas.resize(4, 4, "center")).toEqual({ x: 0, y: 0 });
        expect(canvas.getColor(before)).toBe(0xff0000);
    });

    test("remaps pending changes instead of recording stale ids", async () => {
        const canvas = seeded();

        const written: number[][] = [];
        canvas.recording = {
            writeDelta: async (ids: Set<number>) => {
                written.push([...ids]);
            },
        } as never;

        canvas.resize(8, 6, "bottom-right");
        await canvas.sync();

        // (1,1) of the old 4x4 is (5,3) of the new 8x6 -> 3*8 + 5.
        expect(written).toEqual([[29]]);
    });
});

describe("CanvasService.buildImage", () => {
    /** Renders are counted by the cached buffer changing identity. */
    const renders = async (canvas: CanvasService, run: () => void) => {
        const before = canvas.cachedImage;
        run();
        await canvas.buildImage();

        return canvas.cachedImage !== before;
    };

    test("skips the encode when nothing has changed", async () => {
        const canvas = makeCanvas(8, 8);

        // First render always happens - there is no cached image yet.
        expect(await renders(canvas, () => {})).toBe(true);

        // Between seasons the canvas is static; re-encoding it is pure waste.
        expect(await renders(canvas, () => {})).toBe(false);
        expect(await renders(canvas, () => {})).toBe(false);
    });

    test("re-encodes after a pixel, a reset and a resize", async () => {
        const canvas = makeCanvas(8, 8);
        await canvas.buildImage();

        expect(
            await renders(canvas, () =>
                canvas.setPixel({
                    x: 3,
                    y: 0,
                    color: 0x00ff00,
                    author: 1n,
                    tag: null,
                }),
            ),
        ).toBe(true);

        expect(await renders(canvas, () => canvas.reset(8, 8))).toBe(true);
        expect(
            await renders(canvas, () => canvas.resize(16, 16, "center")),
        ).toBe(true);
    });
});

describe("CanvasService.flush", () => {
    test("re-queues the batch when the recording write fails", async () => {
        const canvas = makeCanvas(4, 4);
        canvas.setPixel({
                    x: 5,
                    y: 0, color: 0x00ff00, author: 1n, tag: null });

        let attempts = 0;
        const written: number[][] = [];

        canvas.recording = {
            writeDelta: async (ids: Set<number>) => {
                attempts++;
                // Fail the first write, the way a full disk would.
                if (attempts === 1) throw new Error("no space left on device");
                written.push([...ids]);
            },
        } as never;

        await expect(canvas.sync()).rejects.toThrow("no space left on device");

        // The batch is still pending, so the next tick picks it back up.
        await canvas.sync();

        expect(attempts).toBe(2);
        expect(written).toEqual([[5]]);
    });
});

describe("CanvasService.contract", () => {
    /* Grown from 4x4 to 8x8 first, so there is origin to give back - a canvas
     * that never grew cannot legally shrink (see the uint32 note below). Then
     * one red pixel dead centre at (4, 4) and one out at (1, 1): the first
     * survives a centred cut, the second does not. */
    const seeded = () => {
        const canvas = makeCanvas(4, 4);
        canvas.resize(8, 8, "center");

        for (const point of [
            { x: 4, y: 4 },
            { x: 1, y: 1 },
        ])
            canvas.setPixel(
                {
                    id: canvas.startPoint(point),
                    color: 0xff0000,
                    author: 7n,
                    tag: 9n,
                },
                PLACED_AT,
            );

        return canvas;
    };

    test("keeps the anchored area and re-addresses what survived", () => {
        const canvas = seeded();

        const { offset, destroyed } = canvas.contract(4, 4, "center");

        expect(canvas.width).toBe(4);
        // Two cut from each side, so the old top-left is now outside.
        expect(offset).toEqual({ x: -2, y: -2 });
        expect(destroyed).toBe(1);

        const moved = pack(2, 2);
        expect(canvas.getColor(moved)).toBe(0xff0000);
        expect(canvas.getPixel(moved)).toMatchObject({
            id: moved,
            author: 7n,
            tag: 9n,
            // Carried across, exactly as growing does.
            placedAt: PLACED_AT,
        });
    });

    test("destroys everything outside the surviving area", () => {
        const canvas = seeded();

        canvas.contract(4, 4, "center");

        expect(canvas.pixels.size).toBe(1);
        for (const [id] of canvas.pixels) expect(id).toBeLessThan(16);
    });

    /* The mirror of growing: art moved towards the origin, so the origin moves
     * back by the same amount and a canonical coordinate keeps meaning what it
     * meant. */
    test("winds the origin back exactly as far as growing wound it on", () => {
        const canvas = makeCanvas(8, 8);

        canvas.resize(16, 16, "center");
        expect([canvas.originX, canvas.originY]).toEqual([4, 4]);

        canvas.contract(8, 8, "center");
        expect([canvas.originX, canvas.originY]).toEqual([0, 0]);
    });

    /**
     * `Canvas.origin_x` on the wire and molten's `Keyframe.origin_x` are both
     * uint32, so a canvas cut into the space its season started in has an
     * origin it cannot express - and every permalink built against it would be
     * wrong by the difference.
     */
    test("refuses to cut into the season's own canonical space", () => {
        const canvas = makeCanvas(8, 8);

        expect(() => canvas.contract(4, 4, "center")).toThrow(
            /origin before the season/,
        );
        // Nothing moved: it throws before touching anything.
        expect(canvas.width).toBe(8);
    });

    test("refuses to grow, and refuses to vanish", () => {
        const canvas = makeCanvas(8, 8);

        expect(() => canvas.contract(12, 12, "center")).toThrow(/only shrinks/);
        expect(() => canvas.contract(0, 0, "center")).toThrow(/vanish/);
    });

    /* A pending id that did not survive has no pixel left to describe, and
     * writing it would encode whatever now lives at that address. */
    test("drops pending changes that were cut away", async () => {
        const canvas = makeCanvas(8, 8);
        canvas.resize(16, 16, "center");

        canvas.setPixel({
            id: pack(0, 0),
            color: 0x00ff00,
            author: 7n,
            tag: null,
        });
        canvas.setPixel({
            id: pack(8, 8),
            color: 0x0000ff,
            author: 7n,
            tag: null,
        });

        canvas.contract(8, 8, "center");

        const written: number[][] = [];
        canvas.recording = {
            writeDelta: async (ids: Set<number>) => {
                written.push([...ids]);
            },
        } as never;

        await canvas.sync();

        // Only the pixel that was inside the surviving window.
        expect(written).toEqual([[pack(4, 4)]]);
    });
});

describe("CanvasService.reset", () => {
    test("blanks the canvas at a new size and drops pending changes", async () => {
        const canvas = makeCanvas(4, 4);
        canvas.setPixel({
                    x: 5,
                    y: 0,
            color: 0x00ff00,
            author: 1n,
            tag: null,
        });

        let wrote = false;
        canvas.recording = {
            writeDelta: async () => {
                wrote = true;
            },
        } as never;

        canvas.reset(6, 6);

        expect(canvas.width).toBe(6);
        expect(canvas.getColor(5)).toBe(0xffffff);
        // Blank is an absent entry - see resize above.
        expect(canvas.getPixel(5)).toBeUndefined();
        expect(canvas.pixels.size).toBe(0);

        await canvas.sync();
        expect(wrote).toBe(false);
    });
});

describe("CanvasService.exclusive", () => {
    test("serialises tasks and survives a rejected one", async () => {
        const canvas = makeCanvas(2, 2);
        const order: string[] = [];

        const slow = canvas.exclusive(async () => {
            await Bun.sleep(20);
            order.push("first");
        });

        const failing = canvas
            .exclusive(async () => {
                order.push("second");
                throw new Error("boom");
            })
            .catch(() => order.push("caught"));

        const last = canvas.exclusive(async () => {
            order.push("third");
        });

        await Promise.all([slow, failing, last]);

        expect(order).toEqual(["first", "second", "caught", "third"]);
    });
});

describe("CanvasService canonical coordinates", () => {
    test("starts with local and canonical coordinates identical", () => {
        const canvas = makeCanvas(10, 10);

        expect(canvas.originX).toBe(0);
        expect(canvas.originY).toBe(0);
        expect(canvas.toCanonical({ x: 3, y: 4 })).toEqual({ x: 3, y: 4 });
    });

    test("keeps a canonical point on the same artwork across a resize", () => {
        const canvas = makeCanvas(10, 10);

        canvas.setPixel({
            id: pack(2, 3),
            color: 0x00ff00,
            author: null,
            tag: null,
        });

        const canonical = canvas.toCanonical({ x: 2, y: 3 });

        canvas.resize(20, 20, "bottom-right");

        // The artwork moved to (12, 13) locally, but is still canonical (2, 3).
        expect(canvas.originX).toBe(10);
        expect(canvas.originY).toBe(10);
        expect(canvas.toLocal(canonical)).toEqual({ x: 12, y: 13 });
        expect(
            canvas.getColor(canvas.startPoint(canvas.toLocal(canonical))),
        ).toBe(0x00ff00);
    });

    test("accumulates across expansions", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");
        canvas.resize(30, 24, "center");

        // 10 from the first, then half of each remaining axis.
        expect(canvas.originX).toBe(15);
        expect(canvas.originY).toBe(12);
    });

    test("leaves the origin alone when nothing actually grows", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");
        canvas.resize(20, 20, "center");

        expect(canvas.originX).toBe(10);
        expect(canvas.originY).toBe(10);
    });

    test("goes negative for art painted into space a resize added", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");
        // Local (0, 0) is now ten pixels left of and above where art started.
        expect(canvas.toCanonical({ x: 0, y: 0 })).toEqual({ x: -10, y: -10 });
    });

    test("a new season is a new canonical space", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "center");
        canvas.reset(10, 10);

        expect(canvas.originX).toBe(0);
        expect(canvas.originY).toBe(0);
    });
});

describe("CanvasService.checksum", () => {
    const paint = (
        canvas: CanvasService,
        x: number,
        y: number,
        color: number,
    ) =>
        canvas.setPixel({
            id: canvas.startPoint({ x, y }),
            color,
            author: null,
            tag: null,
        });

    test("is blind to a resize that only moves the artwork", () => {
        const canvas = makeCanvas(10, 10);

        paint(canvas, 1, 1, 0xff0000);
        paint(canvas, 4, 7, 0x0000ff);

        const before = canvas.checksum();

        canvas.resize(40, 40, "center");

        /* The whole point: same art, same digest. A checksum over raw ids
         * would change here purely because the width did, and the Go and C
         * readers would have no way to agree with this one. */
        expect(canvas.checksum()).toBe(before);
    });

    test("changes when a pixel does", () => {
        const canvas = makeCanvas(10, 10);

        paint(canvas, 1, 1, 0xff0000);
        const before = canvas.checksum();

        paint(canvas, 1, 1, 0xff0001);

        expect(canvas.checksum()).not.toBe(before);
    });

    test("is independent of the order pixels were painted in", () => {
        const one = makeCanvas(10, 10);
        paint(one, 8, 8, 0x112233);
        paint(one, 0, 0, 0x445566);

        const two = makeCanvas(10, 10);
        paint(two, 0, 0, 0x445566);
        paint(two, 8, 8, 0x112233);

        expect(one.checksum()).toBe(two.checksum());
    });

    test("ignores untouched white but not white somebody placed", () => {
        const blank = makeCanvas(10, 10);
        const painted = makeCanvas(10, 10);

        painted.setPixel({
            id: painted.startPoint({ x: 5, y: 5 }),
            color: 0xffffff,
            author: 7n,
            tag: null,
        });

        expect(makeCanvas(20, 20).checksum()).toBe(blank.checksum());
        expect(painted.checksum()).not.toBe(blank.checksum());
    });
});
