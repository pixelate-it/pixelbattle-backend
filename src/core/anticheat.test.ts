import { expect, test } from "bun:test";
import { loadAnticheat } from "./anticheat";
import { LiveStats } from "@modules/stats";

const missing = async (): Promise<never> => {
    throw new Error("absent");
};

test("off needs no extension, including on production builds", async () => {
    expect(await loadAnticheat("off", true, missing)).toBeNull();
    expect(await loadAnticheat(undefined, false, missing)).toBeNull();
});

test("production requires an explicit mode, and required fails closed", async () => {
    for (const mode of [undefined, "", "false", "optional"])
        await expect(loadAnticheat(mode, true, missing)).rejects.toThrow(
            "ANTICHEAT_MODE",
        );
    await expect(loadAnticheat("required", true, missing)).rejects.toThrow(
        "absent",
    );
    await expect(
        loadAnticheat("required", true, async () => ({
            apiVersion: 2,
            createAnticheat: () => {
                throw new Error("unexpected");
            },
        })),
    ).rejects.toThrow("Unsupported");
});

test("observation errors cannot undo a committed placement", () => {
    const errors: unknown[] = [];
    const stats = new LiveStats(
        () => ({
            record() {
                throw new Error("failure");
            },
            resize() {},
            merge() {},
            flaggedLive() {
                return [];
            },
        }),
        (err) => errors.push(err),
    );
    stats.record(500n, 1, 1, 1, 1000);
    expect(stats.capture().placed.get(500n)).toBe(1);
    expect(errors).toHaveLength(1);
});

test("a broken observer stops startup and releases its resources", async () => {
    let closed = false;
    await expect(
        loadAnticheat("required", true, async () => ({
            apiVersion: 1,
            createAnticheat: () => ({
                penalty: () => 0,
                createLive: () => ({}) as never,
                createSeason: () => {
                    throw new Error("unexpected");
                },
                close() {
                    closed = true;
                },
            }),
        })),
    ).rejects.toThrow("Missing anticheat method record");
    expect(closed).toBe(true);
});
