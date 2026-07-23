import { describe, it, expect } from "bun:test";
import { TemporaryId } from "./temporary-id";

describe("TemporaryId", () => {
    it("hands out 1 as the first id", () => {
        const tid = new TemporaryId();
        expect(tid.nextId).toBe(1);
    });

    it("increments monotonically", () => {
        const tid = new TemporaryId();
        expect(tid.nextId).toBe(1);
        expect(tid.nextId).toBe(2);
        expect(tid.nextId).toBe(3);
    });

    it("never hands out 0, even across a uint32 wraparound", () => {
        const tid = new TemporaryId();
        // Force the internal counter right up to the wraparound boundary.
        (tid as unknown as { sequence: number }).sequence = 0xffffffff;

        expect(tid.nextId).toBe(1);
    });

    it("tracks independently per instance", () => {
        const a = new TemporaryId();
        const b = new TemporaryId();

        expect(a.nextId).toBe(1);
        expect(a.nextId).toBe(2);
        expect(b.nextId).toBe(1);
    });
});
