import { describe, expect, test } from "bun:test";
import { metrics } from "@utils";
import { recordPublishMetrics } from "./plugin";

/** The counter's own last-rendered value - there is no public getter. */
function value(counter: { render(): string[] }) {
    return Number(counter.render().at(-1)!.split(" ").at(-1));
}

describe("recordPublishMetrics", () => {
    /* Regression: `server.publish()` answers <= 0 when the frame went to
     * backpressure or was dropped, reaching nobody - but `framesSent` used to
     * be incremented by the subscriber count regardless, while `bytesSent`
     * right next to it already skipped that case. The two silently disagreed
     * about what "sent" meant exactly when an operator would reach for them
     * to diagnose a delivery problem. */
    test("does not count a dropped or backpressured publish", () => {
        const before = {
            frames: value(metrics.ws.framesSent),
            bytes: value(metrics.ws.bytesSent),
        };

        recordPublishMetrics(10, 0); // dropped
        recordPublishMetrics(10, -1); // backpressure

        expect(value(metrics.ws.framesSent)).toBe(before.frames);
        expect(value(metrics.ws.bytesSent)).toBe(before.bytes);
    });

    test("counts a successful publish once per receiver", () => {
        const before = {
            frames: value(metrics.ws.framesSent),
            bytes: value(metrics.ws.bytesSent),
        };

        recordPublishMetrics(10, 100);

        expect(value(metrics.ws.framesSent)).toBe(before.frames + 10);
        expect(value(metrics.ws.bytesSent)).toBe(before.bytes + 1000);
    });
});
