import { describe, expect, test } from "bun:test";
import { SerialQueue } from "./serial-queue";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("SerialQueue", () => {
    test("runs tasks one at a time, in the order they arrived", async () => {
        const queue = new SerialQueue();
        const order: string[] = [];

        const slow = queue.run(async () => {
            await tick();
            order.push("first");
        });
        const fast = queue.run(() => {
            order.push("second");
        });

        await Promise.all([slow, fast]);

        expect(order).toEqual(["first", "second"]);
    });

    /* Chained with the task as both handlers, so a throwing task still runs in
     * its turn and cannot wedge what is queued behind it. */
    test("a throwing task does not stop the queue", async () => {
        const queue = new SerialQueue();
        const ran: string[] = [];

        const failing = queue.run(async () => {
            ran.push("failing");
            throw new Error("nope");
        });
        const after = queue.run(() => {
            ran.push("after");
        });

        await expect(failing).rejects.toThrow("nope");
        await after;

        expect(ran).toEqual(["failing", "after"]);
    });

    describe("depth", () => {
        test("counts what is queued and not yet settled", async () => {
            const queue = new SerialQueue();

            expect(queue.depth).toBe(0);

            const first = queue.run(() => tick());
            const second = queue.run(() => tick());

            expect(queue.depth).toBe(2);

            await first;
            await second;
            // One more turn for the queue's own bookkeeping continuation.
            await tick();

            expect(queue.depth).toBe(0);
        });

        test("drops back even when a task threw", async () => {
            const queue = new SerialQueue();

            const failing = queue.run(async () => {
                throw new Error("nope");
            });

            expect(queue.depth).toBe(1);

            await expect(failing).rejects.toThrow("nope");
            await tick();

            expect(queue.depth).toBe(0);
        });
    });

    /**
     * What `ModeService`'s sweep depends on, and the reason it is safe to read
     * the canvas right after `await canvas.exclusive(...)` returns.
     *
     * The queue registers its own continuation on the task's promise *before*
     * the caller's `await` registers one, so when the task settles the caller's
     * continuation is already queued ahead of anything the queue then schedules.
     * A follow-up task therefore cannot start until the awaiting caller has had
     * its synchronous turn - which is what lets the sweep commit and broadcast
     * in one turn, with no resize able to land between them.
     */
    test("an awaiting caller resumes before the next queued task starts", async () => {
        const queue = new SerialQueue();
        const order: string[] = [];

        const first = queue.run(() => "done");

        // Queued while the first is still outstanding.
        void queue.run(() => {
            order.push("next task");
        });

        await first;
        order.push("caller resumed");

        await tick();

        expect(order).toEqual(["caller resumed", "next task"]);
    });
});
