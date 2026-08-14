import { describe, expect, test } from "bun:test";
import { LagMonitor } from "./lag";

describe("LagMonitor", () => {
    test("says nothing while runs fit inside their interval", () => {
        const lag = new LagMonitor(1000);

        expect(lag.done(0, 900)).toBeNull();
        expect(lag.done(1000, 1999)).toBeNull();
    });

    test("reports a run that overran, with what it was given", () => {
        const lag = new LagMonitor(1000);

        expect(lag.done(0, 2500)).toEqual({
            ranMs: 2500,
            intervalMs: 1000,
            skipped: 0,
        });
    });

    /* A run can finish inside its interval and still have cost a cycle, if the
     * one before it was the slow one - so a dropped cycle is worth reporting
     * on its own. */
    test("reports a dropped cycle even when the run itself kept up", () => {
        const lag = new LagMonitor(1000);

        lag.skip();

        expect(lag.done(0, 100)).toMatchObject({ skipped: 1 });
    });

    /**
     * The condition this catches is exactly the one that repeats: a server
     * that cannot keep up cannot keep up every cycle, and a warning per cycle
     * costs more than the problem does.
     */
    test("does not repeat itself inside the reporting window", () => {
        const lag = new LagMonitor(1000, 30_000);

        expect(lag.done(0, 2000)).not.toBeNull();
        expect(lag.done(2000, 4000)).toBeNull();
        expect(lag.done(4000, 6000)).toBeNull();

        expect(lag.done(40_000, 42_000)).not.toBeNull();
    });

    /* The count is "since you were last told", not "since the last cycle" -
     * otherwise a burst of skips reports as one. */
    test("counts every cycle dropped since the last report", () => {
        const lag = new LagMonitor(1000, 10_000);

        lag.skip();
        lag.skip();
        expect(lag.done(0, 5000)).toMatchObject({ skipped: 2 });

        lag.skip();
        expect(lag.done(20_000, 25_000)).toMatchObject({ skipped: 1 });
    });
});
