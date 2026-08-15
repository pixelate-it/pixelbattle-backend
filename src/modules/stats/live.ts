import { orderBy } from "es-toolkit";
import type { CanvasService } from "@modules/canvas";
import { readRecordingEvents, recordingPath } from "@modules/canvas/reader";
import { Heatmap } from "./heatmap";
import { unpackX, unpackY } from "@modules/canvas/coordinates";

export interface LiveStanding {
    user: bigint;
    placed: number;
    survived: number;
    tag: bigint | null;
}

/**
 * Running-season totals, maintained in memory.
 *
 * Two halves with very different costs:
 *
 * - `survived` and the per-tag split are read straight off `canvas.pixels`,
 *   which is already the authoritative live state. Nothing to maintain.
 * - `placed` has no live source - an overwritten pixel leaves no trace on the
 *   canvas - so it is counted here as placements happen, and rebuilt from the
 *   season's recording on boot.
 *
 * All of it is discarded when a season ends; the durable numbers come from the
 * aggregation job, which replays the recording and owes nothing to this.
 */
export class LiveStats {
    private placed = new Map<bigint, number>();

    /** Per-pixel placement counts for the running season. */
    public readonly heat = new Heatmap();

    /** Which game the counts belong to, so a season change cannot go unnoticed. */
    private game: bigint | null = null;

    private seeding: Promise<void> | null = null;

    /** Counts one placement against its author. Called from the pixel op. */
    public record(author: bigint) {
        this.placed.set(author, (this.placed.get(author) ?? 0) + 1);
    }

    /**
     * Counts a flush against the heat map.
     *
     * Deliberately per *flush*, not per placement. A delta carries one entry
     * per changed pixel however many times it was painted in that window - the
     * change set is a Set of ids - so counting placements here would produce a
     * number no replay of the recording could ever reproduce, and the map
     * would visibly cool after a restart. Counting windows means live and
     * recovered figures are the same number by construction.
     *
     * So "hot" reads as *how many flush windows this pixel was fought over*,
     * which is also the more useful signal: it measures sustained contest
     * rather than one person spamming a single pixel.
     */
    public recordWindow(ids: Iterable<number>) {
        for (const id of ids) this.heat.record(unpackX(id), unpackY(id));
    }

    /** Drops everything, for a season that has just started. */
    public reset(
        game: bigint | null,
        width = 0,
        height = 0,
        minX = 0,
        minY = 0,
    ) {
        this.placed = new Map();
        this.game = game;
        this.seeding = null;
        this.heat.reset(width, height, minX, minY);
    }

    /**
     * Rebuilds `placed` by replaying the running season's recording.
     *
     * Without this a restart mid-season resets everyone's placement count to
     * zero while their surviving pixels stay on the canvas, which reads as the
     * numbers being broken rather than merely stale.
     *
     * Single-flight: several callers awaiting the same seed share one replay.
     */
    public seed(
        game: bigint,
        filename: string,
        size: { width: number; height: number; minX: number; minY: number },
    ): Promise<void> {
        if (this.game === game && this.seeding) return this.seeding;

        this.reset(game, size.width, size.height, size.minX, size.minY);

        this.seeding = (async () => {
            const counts = new Map<bigint, number>();

            for await (const event of readRecordingEvents(
                recordingPath(filename),
            )) {
                if (event.type === "resize") {
                    this.heat.resize(
                        event.width,
                        event.height,
                        event.minX,
                        event.minY,
                    );
                    continue;
                }

                if (event.type !== "delta") continue;

                for (const pixel of event.changes) {
                    if (pixel.x != null && pixel.y != null)
                        this.heat.record(pixel.x, pixel.y);
                    if (pixel.author == null) continue;

                    const author =
                        typeof pixel.author === "number"
                            ? BigInt(pixel.author)
                            : pixel.author.toBigInt();

                    if (!author) continue;

                    counts.set(author, (counts.get(author) ?? 0) + 1);
                }
            }

            /* Merge rather than replace: placements landing while the replay
             * ran are already in `this.placed` and must not be dropped. */
            for (const [author, count] of counts) {
                this.placed.set(author, (this.placed.get(author) ?? 0) + count);
            }
        })();

        return this.seeding;
    }

    /**
     * Current standings, ordered the same way the finished-season rows are.
     *
     * One pass over the canvas - at the size cap that is 1.5M entries, so the
     * route caches this rather than rebuilding per request.
     */
    public standings(canvas: CanvasService): LiveStanding[] {
        const survived = new Map<bigint, number>();
        const tags = new Map<bigint, bigint | null>();

        for (const meta of canvas.pixels.values()) {
            if (meta.author === null) continue;

            survived.set(meta.author, (survived.get(meta.author) ?? 0) + 1);
            tags.set(meta.author, meta.tag);
        }

        const users = new Set([...this.placed.keys(), ...survived.keys()]);
        const rows: LiveStanding[] = [];

        for (const user of users) {
            rows.push({
                user,
                placed: this.placed.get(user) ?? 0,
                survived: survived.get(user) ?? 0,
                tag: tags.get(user) ?? null,
            });
        }

        /* Same deterministic ordering the aggregated rows use, so a season
         * does not appear to reshuffle the moment it ends. The id tie-break is
         * what makes it total - orderBy compares bigints with `<`/`>`, so it
         * ranks them by value rather than as text. */
        return orderBy(
            rows,
            ["placed", "survived", "user"],
            ["desc", "desc", "asc"],
        );
    }
}
