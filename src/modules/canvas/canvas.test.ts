import { describe, expect, test } from "bun:test";
import { CanvasService } from "./service";
import { anchorOffset, type CanvasAnchor, type Point } from "./types";
import { pack } from "./coordinates";

/* CanvasService.create() arms two intervals and renders a PNG; the resize
 * logic itself needs none of that, so tests drive a bare instance through the
 * private constructor. */
const makeCanvas = (width: number, height: number, min?: Point) =>
    new (
        CanvasService as unknown as new (
            width: number,
            height: number,
            min?: Point,
            bitPP?: number,
        ) => CanvasService
    )(width, height, min);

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
        expect(canvas.getPixel(1, 1)).toEqual({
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

        expect(canvas.contains(7, 5)).toBe(true);
        expect(canvas.getColor(7, 5)).toBe(0xffffff);
        expect(canvas.getPixel(7, 5)).toBeUndefined();
    });

    test("carries only the pixels somebody painted", () => {
        const canvas = seeded();
        const painted = canvas.pixels.size;

        canvas.resize(80, 60, "center");

        // Not 4,800 entries for a canvas of that many addressable ids.
        expect(canvas.pixels.size).toBe(painted);
    });

    test("keeps every pre-existing pixel where it was painted", () => {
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
                expect(canvas.getColor(x, y)).toBe(
                    (x + 1) * 0x010000 + (y + 1),
                );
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

    /* reframe() is also what a replayed Resize chunk calls directly, with a
     * corner read straight off disk - so this is the same guard that keeps a
     * corrupted file from crashing recovery instead of being rejected. */
    test("refuses a corner that would put a pixel outside what pack can round-trip", () => {
        expect(() => makeCanvas(4, 4).reframe(4, 4, 1_000_000, 0)).toThrow(
            RangeError,
        );
        expect(() => makeCanvas(4, 4).reframe(4, 4, 0, -1_000_000)).toThrow(
            RangeError,
        );
    });

    test("is a no-op at the same size", () => {
        const canvas = seeded();

        expect(canvas.resize(4, 4, "center")).toEqual({ x: 0, y: 0 });
        expect(canvas.getColor(1, 1)).toBe(0xff0000);
    });

    /* This is what the change bought. A pending change used to be an id
     * against the old width, so a resize before the flush would have written
     * it out naming a different pixel - which is why the publisher and the
     * canvas both had to be emptied inside the resize lock. Nothing moves any
     * more, so nothing has to be thrown away. */
    test("leaves pending changes queued under the same coordinate", async () => {
        const canvas = seeded();

        const written: number[][] = [];
        canvas.recording = {
            writeDelta: async (ids: Set<number>) => {
                written.push([...ids]);
            },
        } as never;

        canvas.resize(8, 6, "bottom-right");
        await canvas.sync();

        expect(written).toEqual([[pack(1, 1)]]);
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

    test("imageCurrentAt is the render's start while dirty, and now when not", async () => {
        const canvas = makeCanvas(8, 8);

        const before = Date.now();
        await canvas.buildImage();
        const rendered = canvas.imageCurrentAt();
        // Clean: current as of the call, not of the render.
        expect(rendered).toBeGreaterThanOrEqual(before);

        canvas.setPixel({ x: 1, y: 1, color: 0xff, author: 1n, tag: null });
        const stamped = canvas.imageCurrentAt();
        // Dirty: no later than the render's start, and frozen there.
        expect(stamped).toBeLessThanOrEqual(rendered);
        expect(canvas.imageCurrentAt()).toBe(stamped);
    });

    test("a fresh render waits out the one in flight and covers the resize", async () => {
        const canvas = makeCanvas(8, 8);
        canvas.setPixel({ x: 0, y: 0, color: 0xff0000, author: 1n, tag: null });

        // The tick's render, started against the 8x8 buffer.
        const tick = canvas.buildImage();
        canvas.resize(16, 16, "top-left");

        // A plain call still skips while one is outstanding...
        await canvas.buildImage();
        // ...a fresh one does not return until the image is the new size.
        await canvas.buildImage({ fresh: true });
        await tick;

        const header = canvas.cachedImage!;
        // PNG IHDR: width and height are big-endian at bytes 16 and 20.
        expect(header.readUInt32BE(16)).toBe(16);
        expect(header.readUInt32BE(20)).toBe(16);
    });
});

describe("CanvasService.flush", () => {
    test("re-queues the batch when the recording write fails", async () => {
        const canvas = makeCanvas(4, 4);
        canvas.setPixel({ x: 1, y: 1, color: 0x00ff00, author: 1n, tag: null });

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
        expect(written).toEqual([[pack(1, 1)]]);
    });
});

describe("CanvasService.contract", () => {
    /* Grown from 4x4 to 8x8 centred first, so the canvas reaches two pixels
     * out past the origin on every side. Then one red pixel at (2, 2), which
     * survives a centred cut back to 4x4, and one at (-1, -1) - out in the
     * space the expansion added - which does not. */
    const seeded = () => {
        const canvas = makeCanvas(4, 4);
        canvas.resize(8, 8, "center");

        for (const { x, y } of [
            { x: 2, y: 2 },
            { x: -1, y: -1 },
        ])
            canvas.setPixel(
                { x, y, color: 0xff0000, author: 7n, tag: 9n },
                PLACED_AT,
            );

        return canvas;
    };

    test("keeps the anchored area without moving what survived", () => {
        const canvas = seeded();

        const { offset, destroyed } = canvas.contract(4, 4, "center");

        expect(canvas.width).toBe(4);
        // Two cut from each side, so the old top-left is now outside.
        expect(offset).toEqual({ x: -2, y: -2 });
        expect(destroyed).toBe(1);

        expect(canvas.getColor(2, 2)).toBe(0xff0000);
        expect(canvas.getPixel(2, 2)).toMatchObject({
            x: 2,
            y: 2,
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
        expect([...canvas.pixels.keys()]).toEqual([pack(2, 2)]);
    });

    /* The mirror of growing: the canvas gave back the space it had added, so
     * its corner is back where the season started. */
    test("winds the corner back exactly as far as growing wound it out", () => {
        const canvas = makeCanvas(8, 8);

        canvas.resize(16, 16, "center");
        expect([canvas.minX, canvas.minY]).toEqual([-4, -4]);

        canvas.contract(8, 8, "center");
        expect([canvas.minX, canvas.minY]).toEqual([0, 0]);
    });

    /**
     * This used to throw. The corner went out to clients as an unsigned
     * number, so a canvas cut inside the space its season started in had no
     * way to say where it was - and every coordinate a client held would have
     * been wrong by the difference. A signed coordinate has no such gap, so
     * there is nothing left to refuse.
     */
    test("allows a cut that takes the corner past the season's origin", () => {
        const canvas = makeCanvas(8, 8);
        canvas.setPixel({
            x: 5,
            y: 5,
            color: 0x00ff00,
            author: null,
            tag: null,
        });

        canvas.contract(4, 4, "bottom-right");

        expect([canvas.minX, canvas.minY]).toEqual([4, 4]);
        expect(canvas.contains(0, 0)).toBe(false);
        expect(canvas.getColor(5, 5)).toBe(0x00ff00);
    });

    test("refuses to grow, and refuses to vanish", () => {
        const canvas = makeCanvas(8, 8);

        expect(() => canvas.contract(12, 12, "center")).toThrow(/only shrinks/);
        expect(() => canvas.contract(0, 0, "center")).toThrow(/vanish/);
    });

    /* A pending coordinate that did not survive has no pixel left to describe,
     * and writing it would encode whatever the buffer now holds there. */
    test("drops pending changes that were cut away", async () => {
        const canvas = makeCanvas(8, 8);
        canvas.resize(16, 16, "center");

        canvas.setPixel({ x: 0, y: 0, color: 0x00ff00, author: 7n, tag: null });
        canvas.setPixel({ x: 8, y: 8, color: 0x0000ff, author: 7n, tag: null });

        canvas.contract(8, 8, "center");

        const written: number[][] = [];
        canvas.recording = {
            writeDelta: async (ids: Set<number>) => {
                written.push([...ids]);
            },
        } as never;

        await canvas.sync();

        // Only the pixel that was inside the surviving window.
        expect(written).toEqual([[pack(0, 0)]]);
    });
});

describe("CanvasService.reset", () => {
    test("blanks the canvas at a new size and drops pending changes", async () => {
        const canvas = makeCanvas(4, 4);
        canvas.setPixel({ x: 1, y: 1, color: 0x00ff00, author: 1n, tag: null });

        let wrote = false;
        canvas.recording = {
            writeDelta: async () => {
                wrote = true;
            },
        } as never;

        canvas.reset(6, 6);

        expect(canvas.width).toBe(6);
        expect(canvas.getColor(1, 1)).toBe(0xffffff);
        // Blank is an absent entry - see resize above.
        expect(canvas.getPixel(1, 1)).toBeUndefined();
        expect(canvas.pixels.size).toBe(0);

        await canvas.sync();
        expect(wrote).toBe(false);
    });

    /* A snapshot's window goes here through applySnapshot(); readSnapshot()
     * already refuses one this bad before it ever calls reset(), but reset()
     * guards it too rather than relying on being the only caller that checks. */
    test("refuses a corner that would put a pixel outside what pack can round-trip", () => {
        expect(() =>
            makeCanvas(4, 4).reset(4, 4, { x: 1_000_000, y: 0 }),
        ).toThrow(RangeError);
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

describe("CanvasService corner", () => {
    test("starts on the origin", () => {
        const canvas = makeCanvas(10, 10);

        expect([canvas.minX, canvas.minY]).toEqual([0, 0]);
        expect(canvas.contains(0, 0)).toBe(true);
        expect(canvas.contains(-1, 0)).toBe(false);
    });

    test("keeps a coordinate on the same artwork across a resize", () => {
        const canvas = makeCanvas(10, 10);

        canvas.setPixel({
            x: 2,
            y: 3,
            color: 0x00ff00,
            author: null,
            tag: null,
        });

        canvas.resize(20, 20, "bottom-right");

        /* The canvas grew away from the artwork, so its corner moved out by
         * ten on both axes - and the artwork is still at (2, 3), because that
         * is where somebody painted it. Nothing to convert, which is the whole
         * of what this replaced. */
        expect([canvas.minX, canvas.minY]).toEqual([-10, -10]);
        expect(canvas.getColor(2, 3)).toBe(0x00ff00);
    });

    test("accumulates across expansions", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");
        canvas.resize(30, 24, "center");

        // 10 from the first, then half of each remaining axis.
        expect([canvas.minX, canvas.minY]).toEqual([-15, -12]);
    });

    test("leaves the corner alone when nothing actually grows", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");
        canvas.resize(20, 20, "center");

        expect([canvas.minX, canvas.minY]).toEqual([-10, -10]);
    });

    test("reaches into negative coordinates once it has grown left or up", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "bottom-right");

        expect(canvas.contains(-10, -10)).toBe(true);
        expect(canvas.contains(-11, -10)).toBe(false);
        expect(canvas.contains(9, 9)).toBe(true);
        expect(canvas.contains(10, 9)).toBe(false);
    });

    test("a new season starts on the origin again", () => {
        const canvas = makeCanvas(10, 10);

        canvas.resize(20, 20, "center");
        canvas.reset(10, 10);

        expect([canvas.minX, canvas.minY]).toEqual([0, 0]);
    });

    test("a replayed resize keyframe restores the corner it was given", () => {
        const canvas = makeCanvas(10, 10);

        canvas.reset(20, 20, { x: -5, y: -3 });

        expect([canvas.minX, canvas.minY]).toEqual([-5, -3]);
        expect(canvas.contains(-5, -3)).toBe(true);
        expect(canvas.contains(-6, -3)).toBe(false);
    });
});

describe("CanvasService.checksum", () => {
    const paint = (
        canvas: CanvasService,
        x: number,
        y: number,
        color: number,
    ) => canvas.setPixel({ x, y, color, author: null, tag: null });

    test("is blind to a resize that only moves the artwork", () => {
        const canvas = makeCanvas(10, 10);

        paint(canvas, 1, 1, 0xff0000);
        paint(canvas, 4, 7, 0x0000ff);

        const before = canvas.checksum();

        canvas.resize(40, 40, "center");

        /* The whole point: same art, same digest. A checksum over buffer
         * offsets would change here purely because the width did, and the Go
         * and C readers would have no way to agree with this one. */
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
            x: 5,
            y: 5,
            color: 0xffffff,
            author: 7n,
            tag: null,
        });

        expect(makeCanvas(20, 20).checksum()).toBe(blank.checksum());
        expect(painted.checksum()).not.toBe(blank.checksum());
    });
});

/**
 * A canvas is built with a corner, not just a size.
 *
 * `recover()` sets the real one by replaying a `Resize`, but it returns
 * "rejected" for an unknown format version, a corrupt window or a missing
 * opening resize, and there may be no file at all - and in every one of those
 * cases nothing replays. The canvas then keeps whatever corner it was built
 * with, `roll()` writes an opening `Resize` naming it, and
 * `GameService.attach()` reconciles the game row *to the canvas* - so a default
 * of (0, 0) is not an in-memory mistake, it is persisted over the season's real
 * corner and compounds on every restart after that.
 */
describe("a canvas' starting corner", () => {
    test("defaults to the origin", () => {
        const canvas = makeCanvas(4, 4);

        expect(canvas.minX).toBe(0);
        expect(canvas.minY).toBe(0);
    });

    test("is kept when one is given, negative included", () => {
        const canvas = makeCanvas(4, 4, { x: -500, y: -300 });

        expect(canvas.minX).toBe(-500);
        expect(canvas.minY).toBe(-300);
        // And the window is what `contains` answers with.
        expect(canvas.contains(-500, -300)).toBe(true);
        expect(canvas.contains(0, 0)).toBe(false);
    });

    test("refuses a corner the coordinate range cannot hold", () => {
        expect(() => makeCanvas(4, 4, { x: 1_000_000, y: 0 })).toThrow(
            RangeError,
        );
    });
});

describe("CanvasService.onWrite", () => {
    const pixel = (x: number, y: number, tag: bigint) => ({
        x,
        y,
        color: 0xff0000,
        author: 900_000_000_000_000_001n,
        tag,
    });

    test("reports a placement and a restore with what was there before", () => {
        const canvas = makeCanvas(4, 4);
        const seen: unknown[] = [];
        canvas.onWrite = (key, prev, next, placed) =>
            seen.push([key, prev?.tag, next?.tag, placed]);

        canvas.setPixel(pixel(1, 1, 1n), 100);
        canvas.setPixel(pixel(1, 1, 2n), 200);
        canvas.restore(pixel(1, 1, 1n), 100);

        // Only the placements are placements; the restore is nobody's move.
        expect(seen).toEqual([
            [pack(1, 1), undefined, 1n, true],
            [pack(1, 1), 1n, 2n, true],
            [pack(1, 1), 2n, 1n, false],
        ]);
    });

    /* A cut drops pixels without either write path, and a flush never
     * reports them - this is the only way a consumer hears of it. */
    test("reports each pixel a cut drops, and only those", () => {
        const canvas = makeCanvas(4, 4);
        canvas.setPixel(pixel(0, 0, 1n), 100);
        canvas.setPixel(pixel(3, 3, 1n), 100);

        const seen: unknown[] = [];
        canvas.onWrite = (key, prev, next) => seen.push([key, prev?.tag, next]);

        canvas.contract(2, 2, "top-left");

        expect(seen).toEqual([[pack(3, 3), 1n, undefined]]);
    });
});
