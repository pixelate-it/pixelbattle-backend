import {
    afterEach,
    beforeEach,
    describe,
    expect,
    setSystemTime,
    test,
} from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { pack } from "@modules/canvas";
import { LiveStats } from "./live";

const AT = 1_700_000_000_000;

/* Player ids are snowflakes, never small integers - the 1..255 band is
 * reserved for game modes (see modes/authors.ts), same convention as
 * aggregate.test.ts. */
const ALICE = 900_000_000_000_000_001n;
const BOB = 900_000_000_000_000_002n;
const CHARLIE = 900_000_000_000_000_003n;
const INFECTION = 1n;

describe("LiveStats.record", () => {
    test("behaviorFor is null for an author who has never placed", () => {
        const stats = new LiveStats();
        expect(stats.behaviorFor(ALICE)).toBe(null);
    });

    test("the same colour in a row: near-zero entropy, full run rate", () => {
        const stats = new LiveStats();

        for (let i = 0; i < 5; i++) {
            stats.record(ALICE, i, 0, 0xff0000, AT + i * 1000);
        }

        const behavior = stats.behaviorFor(ALICE)!;
        expect(behavior.sameColorRuns).toBe(4);
        expect(behavior.colorEntropy).toBeCloseTo(0, 10);
    });

    test("five different colours: entropy is log2(5), no runs", () => {
        const stats = new LiveStats();
        const colors = [0x100000, 0x200000, 0x300000, 0x400000, 0x500000];

        colors.forEach((color, i) => {
            stats.record(ALICE, i, 0, color, AT + i * 1000);
        });

        const behavior = stats.behaviorFor(ALICE)!;
        expect(behavior.sameColorRuns).toBe(0);
        expect(behavior.colorEntropy).toBeCloseTo(Math.log2(5), 10);
    });

    test("reclaiming a pixel quickly after it was taken counts as fast", () => {
        const stats = new LiveStats();

        stats.record(ALICE, 0, 0, 0x112233, AT);
        stats.record(BOB, 0, 0, 0x112233, AT + 10_000);
        stats.record(ALICE, 0, 0, 0x112233, AT + 10_500);

        const behavior = stats.behaviorFor(ALICE)!;
        expect(behavior.reclaimCount).toBe(1);
        expect(behavior.fastReclaimCount).toBe(1);
    });

    test("reclaiming a pixel slowly doesn't count as fast", () => {
        const stats = new LiveStats();

        stats.record(ALICE, 0, 0, 0x112233, AT);
        stats.record(BOB, 0, 0, 0x112233, AT + 10_000);
        stats.record(ALICE, 0, 0, 0x112233, AT + 10_000 + 3_600_000);

        const behavior = stats.behaviorFor(ALICE)!;
        expect(behavior.reclaimCount).toBe(1);
        expect(behavior.fastReclaimCount).toBe(0);
    });

    test("a third party taking the pixel isn't credited to anyone as a reclaim", () => {
        const stats = new LiveStats();

        stats.record(ALICE, 0, 0, 0x112233, AT);
        stats.record(BOB, 0, 0, 0x112233, AT + 1000);
        stats.record(CHARLIE, 0, 0, 0x112233, AT + 2000);

        expect(stats.behaviorFor(ALICE)!.reclaimCount).toBe(0);
        expect(stats.behaviorFor(BOB)!.reclaimCount).toBe(0);
        expect(stats.behaviorFor(CHARLIE)!.reclaimCount).toBe(0);
    });

    test("a mode painting over you between two of your own placements is not a reclaim", () => {
        const stats = new LiveStats();

        stats.record(ALICE, 0, 0, 0x112233, AT);
        stats.record(INFECTION, 0, 0, 0x112233, AT + 1000);
        stats.record(ALICE, 0, 0, 0x112233, AT + 1500);

        expect(stats.behaviorFor(ALICE)!.reclaimCount).toBe(0);
    });

    test("reset drops the behaviour accumulators along with everything else", () => {
        const stats = new LiveStats();

        stats.record(ALICE, 0, 0, 0x112233, AT);
        expect(stats.behaviorFor(ALICE)).not.toBe(null);

        stats.reset(null);
        expect(stats.behaviorFor(ALICE)).toBe(null);
    });

    /* A cut destroys the pixels outside it and `aggregate.ts` forgets them;
     * kept here, repainting the regrown cell read as a reclaim. */
    test("a pixel cut away and regrown is not reclaimed by repainting it", () => {
        const stats = new LiveStats();
        stats.reset(1n, 2, 1);

        stats.record(ALICE, 1, 0, 0x112233, AT);
        stats.record(BOB, 1, 0, 0x445566, AT + 1000);

        stats.onResize({ minX: 0, minY: 0, width: 1, height: 1 });
        stats.onResize({ minX: 0, minY: 0, width: 2, height: 1 });

        stats.record(ALICE, 1, 0, 0x112233, AT + 2000);

        expect(stats.behaviorFor(ALICE)!.reclaimCount).toBe(0);
    });

    test("forget takes placements back off an author's total", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 1);

        for (let x = 0; x < 3; x++) stats.record(ALICE, x, 0, 0x112233, AT + x);
        stats.forget(ALICE, 2);

        const canvas = { pixels: new Map() } as never;
        expect(stats.standings(canvas)[0]!.placed).toBe(1);
    });

    /* The aggregated rows have no row at all for a player whose placements
     * were all removed, so the live board must not list them with 0 and 0. */
    test("forget drops an author left with no placements from the board", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 1);

        stats.record(ALICE, 0, 0, 0x112233, AT);
        stats.record(BOB, 1, 0, 0x112233, AT + 1000);
        stats.forget(ALICE, 5);

        const canvas = { pixels: new Map() } as never;
        expect(stats.standings(canvas).map((row) => row.user)).toEqual([BOB]);
    });

    /* Live used to break ties on `survived`, which the final ranking never
     * looks at, so two players level on placements swapped at season end. */
    test("breaks a tie on placements by who placed first, as the final rows do", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 1);

        stats.record(BOB, 0, 0, 0x112233, AT);
        stats.record(ALICE, 1, 0, 0x112233, AT + 1000);

        // Alice holds more of the canvas, which used to put her first.
        const canvas = {
            pixels: new Map([
                [1, { author: ALICE, tag: null, placedAt: AT + 1000 }],
                [2, { author: ALICE, tag: null, placedAt: AT + 1000 }],
            ]),
        } as never;

        expect(stats.standings(canvas).map((row) => row.user)).toEqual([
            BOB,
            ALICE,
        ]);
    });

    test("the SPRT verdict starts undecided on too little data", () => {
        const stats = new LiveStats();
        stats.record(ALICE, 0, 0, 0x112233, AT);

        const { sprt } = stats.behaviorFor(ALICE)!;
        expect(sprt.reclaimRate).toBe("undecided");
        expect(sprt.runRate).toBe("undecided");
    });

    test("the SPRT verdict reaches suspicious on a real reclaim burst - own accumulator, not the placed counter", () => {
        const stats = new LiveStats();

        // Alice takes a pixel back from Bob, over and over, on a third of
        // her own placements - past the calibrated break-even (0.240).
        let at = AT;
        for (let i = 0; i < 100; i++) {
            stats.record(ALICE, i, 0, 0x112233, (at += 1000));
            if (i % 2 === 0) {
                stats.record(BOB, i, 0, 0x112233, (at += 1000));
                stats.record(ALICE, i, 0, 0x112233, (at += 1000));
            }
        }

        expect(stats.behaviorFor(ALICE)!.sprt.reclaimRate).toBe("suspicious");
    });

    test("flaggedLive lists only the accounts an SPRT verdict actually called suspicious", () => {
        const stats = new LiveStats();

        // Bob places ordinarily - never touches a pixel someone just took
        // from him, so his reclaim rate stays at 0/n the whole time.
        for (let i = 0; i < 20; i++) {
            stats.record(BOB, i, 1, 0x112233, AT + i * 1000);
        }

        // Alice repeats Alice's reclaim burst from the test above.
        let at = AT;
        for (let i = 0; i < 100; i++) {
            stats.record(ALICE, i, 0, 0x112233, (at += 1000));
            if (i % 2 === 0) {
                stats.record(BOB, i, 0, 0x112233, (at += 1000));
                stats.record(ALICE, i, 0, 0x112233, (at += 1000));
            }
        }

        const flagged = stats.flaggedLive();
        expect(flagged.map((entry) => entry.user)).toEqual([ALICE]);
        expect(flagged[0]!.sprt.reclaimRate).toBe("suspicious");
    });
});

describe("LiveStats.restore", () => {
    test("puts back what a reset dropped, heat map included", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);
        stats.record(ALICE, 1, 1, 0xff0000, AT);
        stats.heat.record(1, 1);

        const snapshot = stats.capture();
        stats.reset(2n, 8, 8);
        stats.record(BOB, 2, 2, 0x00ff00, AT + 1000);

        stats.restore(snapshot);

        expect(stats.behaviorFor(ALICE)).not.toBe(null);
        expect(stats.behaviorFor(BOB)).toBe(null);
        expect(stats.heat.width).toBe(4);
        expect(stats.heat.counts[1 * 4 + 1]).toBe(1);
    });
});

describe("LiveStats.seed", () => {
    let dir: string;
    let previousDir: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "pixelbattle-live-"));
        previousDir = config.recording.dir;
        config.recording.dir = dir;
    });

    afterEach(async () => {
        config.recording.dir = previousDir;
        await rm(dir, { recursive: true, force: true });
    });

    const px = (x: number, author: bigint, color = 0x112233) => ({
        x,
        y: 0,
        color,
        author: Long.fromBigInt(author),
    });

    /**
     * Writes a minimal but valid recording: header, sizing keyframe, deltas.
     *
     * `at: null` omits the chunk's own timestamp entirely - the legacy,
     * pre-offset-tracking shape `pixelPlacedAt` reads as "no known time" for
     * every pixel in it, rather than a delta whose flush just happens to be
     * some real, non-null number.
     */
    async function writeRecording(
        name: string,
        deltas: { at: number | null; changes: object[] }[],
    ) {
        const chunks: RecordingChunk[] = [
            RecordingChunk.create({
                timestamp: Long.fromNumber(AT),
                header: {
                    version: 3,
                    name: "Season",
                    startedAt: Long.fromNumber(AT),
                },
            }),
            RecordingChunk.create({
                timestamp: Long.fromNumber(AT),
                resize: { width: 4, height: 4, minX: 0, minY: 0 },
            }),
            ...deltas.map((delta) =>
                RecordingChunk.create({
                    ...(delta.at !== null
                        ? { timestamp: Long.fromNumber(delta.at) }
                        : {}),
                    delta: { changes: delta.changes as never },
                }),
            ),
        ];

        const buffer = Buffer.concat(
            chunks.map((chunk) => {
                const body = RecordingChunk.encode(chunk).finish();
                const prefix = Buffer.allocUnsafe(4);
                prefix.writeUInt32BE(body.byteLength);
                return Buffer.concat([prefix, Buffer.from(body)]);
            }),
        );

        await writeFile(join(dir, name), buffer);

        return name;
    }

    test("rebuilds a reclaim signal that happened entirely before the restart", async () => {
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE)] },
            { at: AT + 10_000, changes: [px(0, BOB)] },
            { at: AT + 10_500, changes: [px(0, ALICE)] },
        ]);

        const stats = new LiveStats();
        await stats.seed(1n, name, { width: 4, height: 4, minX: 0, minY: 0 });

        const behavior = stats.behaviorFor(ALICE)!;
        expect(behavior.reclaimCount).toBe(1);
        expect(behavior.fastReclaimCount).toBe(1);
    });

    test("a mode's blot between a take and a repaint is not a reclaim after a restart either", async () => {
        /* What the live path already gets right (above, through
         * recordSystemWrite) and aggregate.ts too. The replay skipped the
         * mode's pixel before moving ownership, so it still read Bob as the
         * owner and Alice's repaint as taking it back from him. */
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE)] },
            { at: AT + 10_000, changes: [px(0, BOB)] },
            { at: AT + 20_000, changes: [px(0, INFECTION)] },
            { at: AT + 30_000, changes: [px(0, ALICE)] },
        ]);

        const stats = new LiveStats();
        await stats.seed(1n, name, { width: 4, height: 4, minX: 0, minY: 0 });

        expect(stats.behaviorFor(ALICE)!.reclaimCount).toBe(0);
        // Still not a player, for the board or the SPRT.
        expect(stats.behaviorFor(INFECTION)).toBeNull();
    });

    /**
     * The bug this guards: the replay used to store `at ?? 0` as the
     * acquisition time whenever a delta carried none - Bob's, here - so
     * Alice's later reclaim computed its latency against epoch 0 instead of
     * leaving it unknown, a multi-decade "latency" that would have poisoned
     * reclaimLatencyMean/M2 for the rest of the season.
     */
    test("rebuilds a reclaim through an acquisition with no known time, uncounted for latency", async () => {
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE)] },
            // Bob's own delta carries no timestamp at all.
            { at: null, changes: [px(0, BOB)] },
            { at: AT + 1000, changes: [px(0, ALICE)] },
        ]);

        const stats = new LiveStats();
        await stats.seed(1n, name, { width: 4, height: 4, minX: 0, minY: 0 });

        const behavior = stats.behaviorFor(ALICE)!;
        // Still recognised as a reclaim - the ownership pattern alone says
        // so, independent of whether the timing is known.
        expect(behavior.reclaimCount).toBe(1);
        // But nothing here can say how fast it was.
        expect(behavior.fastReclaimCount).toBe(0);
        expect(behavior.reclaimLatencyMeanMs).toBeNull();
    });

    /**
     * Nobody awaits `seed()` - `StatsService.create()` fires it with `void` - so
     * it runs for as long as the recording takes while the rest of the server
     * carries on. `reset()` is what a season start calls, and it swaps out every
     * structure the replay is filling; it cannot cancel the loop.
     *
     * Until the replay checked, it went on writing the *old* season's pixels
     * into the heat map `GET /heatmap.png` was serving for the new one, and then
     * merged every old player's counts, behaviour accumulators and pixel
     * ownership into the new season's maps - wrong standings, wrong SPRT triage,
     * wrong heat map, for the rest of the new season's run.
     */
    test("keeps the replay out of a new season reset underneath it", async () => {
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE, 0xff0000)] },
            { at: AT + 1000, changes: [px(1, BOB, 0x00ff00)] },
        ]);

        const stats = new LiveStats();
        const seeding = stats.seed(1n, name, {
            width: 4,
            height: 4,
            minX: 0,
            minY: 0,
        });

        /* Synchronous, and before the replay's first await resolves - exactly
         * where a tick that ends one season and starts the next lands. */
        stats.reset(2n, 8, 8, 0, 0);

        await seeding;

        // Nothing of season 1 reached season 2's maps.
        expect(stats.behaviorFor(ALICE)).toBeNull();
        expect(stats.behaviorFor(BOB)).toBeNull();
        /* `total` is the cell count, so it is 8x8 either way - what matters is
         * that no cell was lit. Season 1's two placements would have landed at
         * (0,0) and (1,0), which season 2's grid also covers. */
        expect([...stats.heat.counts].filter(Boolean)).toEqual([]);
    });

    /* Regression: the replay used to quit at the season change, so a start
     * that then failed restored a season missing everything before the boot,
     * with nothing left to reseed it. */
    test.each([
        ["after the replay finished", true],
        ["while the replay is still running", false],
    ])(
        "hands the replay back to a season restored %s",
        async (_, finishFirst) => {
            const name = await writeRecording("1.mltn", [
                { at: AT, changes: [px(0, ALICE, 0xff0000)] },
                { at: AT + 1000, changes: [px(1, BOB, 0x00ff00)] },
            ]);

            const stats = new LiveStats();
            const seeding = stats.seed(1n, name, {
                width: 4,
                height: 4,
                minX: 0,
                minY: 0,
            });

            // A season start: capture, then reset onto the new season.
            const snapshot = stats.capture();
            stats.reset(2n, 8, 8, 0, 0);

            if (finishFirst) await seeding;
            // ...which fails, and puts season 1 back.
            stats.restore(snapshot);
            await seeding;

            expect(stats.behaviorFor(ALICE)).not.toBeNull();
            expect(stats.behaviorFor(BOB)).not.toBeNull();
            expect(stats.heat.width).toBe(4);
            expect([...stats.heat.counts].filter(Boolean)).toEqual([1, 1]);
        },
    );

    test("drops the replay of a season whose successor started for good", async () => {
        /* The other side of the test above: once the start has gone through,
         * nothing can restore season 1, so its replay is not kept around for
         * the whole of season 2 - neither parked when it finishes nor folded
         * into season 2's maps. */
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE, 0xff0000)] },
            { at: AT + 1000, changes: [px(1, BOB, 0x00ff00)] },
        ]);

        const stats = new LiveStats();
        const seeding = stats.seed(1n, name, {
            width: 4,
            height: 4,
            minX: 0,
            minY: 0,
        });

        const snapshot = stats.capture();
        stats.reset(2n, 8, 8, 0, 0);
        stats.settle();
        await seeding;

        // A restore that comes anyway has nothing parked to fold back in.
        stats.restore(snapshot);
        expect(stats.behaviorFor(ALICE)).toBeNull();
        expect([...stats.heat.counts].filter(Boolean)).toEqual([]);
    });

    test("the replay wins over a live call landing before seeding finishes", async () => {
        /* Deliberately just one placement in the file, so the replay's
         * reconstruction is unambiguous - a live call to record() lands for
         * the same author before seed() resolves, and the documented "replay
         * wins" rule means that call's contribution to the behaviour
         * accumulator does not survive, even though it does survive in
         * `placed` (an ordinary counter, merged additively). */
        const name = await writeRecording("1.mltn", [
            { at: AT, changes: [px(0, ALICE, 0xff0000)] },
        ]);

        const stats = new LiveStats();
        const seeding = stats.seed(1n, name, {
            width: 4,
            height: 4,
            minX: 0,
            minY: 0,
        });

        // Lands before the replay's merge step - seed()'s async body has not
        // reached its first await yet when this synchronous call runs.
        stats.record(ALICE, 1, 0, 0x00ff00, AT + 500);

        await seeding;

        /* If the live call's colour had survived, two distinct colours would
         * push entropy to log2(2) = 1. Zero means only the replay's single
         * colour made it through - the documented overwrite, not a merge. */
        expect(stats.behaviorFor(ALICE)!.colorEntropy).toBeCloseTo(0, 10);
        expect(stats.behaviorFor(ALICE)!.distinctColors).toBe(1);
    });

    /* The canvas only knows surviving pixels: Alice's last placement, under
     * tag 8, was painted over, and an older pixel under tag 7 survived. The
     * replay knows better and has to win - by time, not by who came first. */
    test("lets the replay correct who played for whom by time", async () => {
        const later = (tag: string) => ({
            x: 1,
            y: 0,
            color: 0x112233,
            author: Long.fromBigInt(ALICE),
            tag: Long.fromString(tag),
        });
        const name = await writeRecording("1.mltn", [
            { at: AT + 5_000, changes: [later("8")] },
        ]);

        const stats = new LiveStats();
        const seeding = stats.seed(1n, name, {
            width: 4,
            height: 4,
            minX: 0,
            minY: 0,
        });

        stats.rebuildFrom(
            new Map([
                [
                    pack(0, 0),
                    { x: 0, y: 0, author: ALICE, tag: 7n, placedAt: AT },
                ],
            ]),
            AT,
        );
        expect(stats.lastTagOf(ALICE)).toBe(7n);

        await seeding;
        expect(stats.lastTagOf(ALICE)).toBe(8n);
    });

    /* The replay pays every sample instant before the live sampler's first,
     * so the scores a restart would otherwise lose come back. */
    test("restores territory scores earned before the restart", async () => {
        const period = config.territories.sampleMs;
        const now = AT + 30 * 60_000;
        setSystemTime(new Date(now));

        try {
            const tag = Long.fromString("7");
            // Five of the 16 pixels the 4x4 canvas leaves of sector (0, 0).
            const changes = [0, 1, 2, 3, 4].map((i) => ({
                x: i % 4,
                y: Math.floor(i / 4),
                color: 0x112233,
                author: Long.fromBigInt(ALICE),
                tag,
            }));
            const name = await writeRecording("1.mltn", [{ at: AT, changes }]);

            const stats = new LiveStats();
            await stats.seed(1n, name, {
                width: 4,
                height: 4,
                minX: 0,
                minY: 0,
            });

            /* Held from the first instant the pixels had matured at, up to
             * (not including) the first one the live sampler takes. */
            const first =
                Math.ceil((AT + config.territories.maturityMs) / period) *
                period;
            const last = Math.ceil(now / period) * period;
            const samples = (last - first) / period;

            expect(stats.territory.scoreboard().get(7n)!.score).toBeCloseTo(
                samples * (period / 60_000),
                10,
            );
        } finally {
            setSystemTime();
        }
    });

    /* As in the aggregation: a territory bug costs the scores from before
     * the boot, not the placement counts and signals the same replay rebuilds. */
    test("a failing territory replay does not cost the rest of the seed", async () => {
        setSystemTime(new Date(AT + 30 * 60_000));

        try {
            const changes = [0, 1, 2, 3].map((x) => ({
                ...px(x, ALICE),
                tag: Long.fromString("7"),
            }));
            const name = await writeRecording("1.mltn", [{ at: AT, changes }]);

            const stats = new LiveStats();
            const failures: unknown[] = [];
            stats.tagActive = () => {
                throw new Error("territory bug");
            };
            stats.territoryFailed = (err) => failures.push(err);

            await stats.seed(1n, name, {
                width: 4,
                height: 4,
                minX: 0,
                minY: 0,
            });

            expect(failures).toHaveLength(1);
            // Four placements: three chances to repeat a colour.
            expect(stats.behaviorFor(ALICE)!.runOpportunities).toBe(3);
            expect(stats.territory.scoreboard().size).toBe(0);
        } finally {
            setSystemTime();
        }
    });
});

describe("LiveStats territories", () => {
    const period = config.territories.sampleMs;
    const window = { minX: 0, minY: 0, width: 4, height: 4 };

    /** A ledger holding sector (0, 0) for tag 7 with pixels of no known time. */
    function holding(stats: LiveStats) {
        for (let i = 0; i < 5; i++) {
            const x = i % 4;
            const y = Math.floor(i / 4);
            stats.territory.write(pack(x, y), undefined, {
                x,
                y,
                author: ALICE,
                tag: 7n,
                placedAt: null,
            });
        }
    }

    afterEach(() => setSystemTime());

    test("takes every instant that has come, and only those", () => {
        setSystemTime(new Date(AT));
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);
        holding(stats);

        const first = Math.ceil(AT / period) * period;
        stats.sampleTerritories(window, first + 2 * period);
        stats.sampleTerritories(window, first + 2 * period + 1);

        expect(stats.territory.scoreboard().get(7n)!.score).toBeCloseTo(
            3 * (period / 60_000),
            10,
        );
    });

    test("does not pay a long stall instant by instant", () => {
        setSystemTime(new Date(AT));
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);
        holding(stats);

        stats.sampleTerritories(window, AT + 1000 * period);

        expect(stats.territory.scoreboard().get(7n)!.score).toBeCloseTo(
            period / 60_000,
            10,
        );
    });

    test("remembers the tag a player last painted under, not a mode's", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);

        const meta = (author: bigint, tag: bigint | null) => ({
            x: 0,
            y: 0,
            author,
            tag,
            placedAt: AT,
        });

        stats.noteWrite(pack(0, 0), undefined, meta(ALICE, 7n));
        stats.noteWrite(pack(0, 0), meta(ALICE, 7n), meta(ALICE, 8n));
        // Untagged since: still counted as having played for 8.
        stats.noteWrite(pack(0, 0), meta(ALICE, 8n), meta(ALICE, null));
        stats.noteWrite(pack(1, 0), undefined, meta(INFECTION, 9n));

        expect(stats.lastTagOf(ALICE)).toBe(8n);
        expect(stats.lastTagOf(INFECTION)).toBeNull();
        expect(stats.lastTagOf(BOB)).toBeNull();
    });

    /* A rollback restoring Alice's older pixel is not Alice playing for her
     * old tag again. */
    test("a restore does not change who played for whom", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);

        const meta = (tag: bigint) => ({
            x: 0,
            y: 0,
            author: ALICE,
            tag,
            placedAt: AT,
        });

        stats.noteWrite(pack(0, 0), undefined, meta(8n), true);
        stats.noteWrite(pack(0, 0), meta(8n), meta(7n), false);

        expect(stats.lastTagOf(ALICE)).toBe(8n);
    });

    /* A rollback with no compaction restores through `setPixel`, so the hook
     * reads it as a placement - at the pixel's own, older time. */
    test("an older pixel written as a placement does not change who played for whom", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);

        const meta = (tag: bigint, placedAt: number) => ({
            x: 0,
            y: 0,
            author: ALICE,
            tag,
            placedAt,
        });

        stats.noteWrite(pack(0, 0), undefined, meta(8n, AT), true);
        stats.noteWrite(pack(0, 0), meta(8n, AT), meta(7n, AT - 60_000), true);

        expect(stats.lastTagOf(ALICE)).toBe(8n);
    });

    /* Map order is insertion order, not time: the rebuild has to pick by the
     * newest surviving pixel. */
    test("rebuilds who played for whom by the newest pixel", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);

        const pixels = new Map([
            [pack(0, 0), { x: 0, y: 0, author: ALICE, tag: 8n, placedAt: AT }],
            [
                pack(1, 0),
                { x: 1, y: 0, author: ALICE, tag: 7n, placedAt: AT - 1 },
            ],
        ]);

        stats.rebuildFrom(pixels, AT);
        expect(stats.lastTagOf(ALICE)).toBe(8n);
    });

    test("a failed season start puts the old ledger back", () => {
        const stats = new LiveStats();
        stats.reset(1n, 4, 4);
        holding(stats);
        stats.sampleTerritories(window, Date.now() + period);

        const before = stats.territory;
        const snapshot = stats.capture();

        stats.reset(2n, 8, 8);
        expect(stats.territory).not.toBe(before);
        expect(stats.territory.scoreboard().size).toBe(0);

        stats.restore(snapshot);
        expect(stats.territory).toBe(before);
        expect(stats.territory.holderOf(0, 0)).toBe(7n);
    });
});
