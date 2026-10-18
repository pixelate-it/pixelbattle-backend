import type { FastifyInstance } from "fastify";
import { chunk } from "es-toolkit";
import { unpackX, unpackY } from "@modules/canvas";
import { config } from "@core/config";
import { Envelope, type ModeState } from "@proto";
import { LagMonitor } from "@utils";
import { broadcast } from "@core/websocket";
import { GameStatus } from "@modules/game/entity";
import { BROADCAST_CHUNK, type CanvasAnchor } from "@modules/canvas";
import type { ModeId } from "@shared";
import { systemAuthorFor } from "./authors";
import { releasePixels } from "./release";
import { Painter } from "./painter";
import { MODES, MODE_ORDER } from "./registry";
import type { BoundMode, GameMode, ModeContext } from "./types";

interface Slot {
    bound: BoundMode;
    author: bigint;
    overrides: ReadonlySet<bigint>;
    tickMs: number;
    nextTickAt: number;
}

/** The `tickMs` a season's mode entry was configured with, if any. */
function configuredTickMs(config: unknown): number | undefined {
    const value = (config as { tickMs?: unknown } | null)?.tickMs;

    return typeof value === "number" && Number.isFinite(value)
        ? value
        : undefined;
}

/**
 * Runs the season's modes: binds them to the game they belong to, gives them a
 * turn on a timer, and is the only place their writes reach the canvas.
 *
 * One timer for every mode rather than one each, and one `exclusive()` for the
 * whole sweep: everything painted in a sweep then lands in a single delta and
 * a single broadcast, so a season with three painting modes costs the
 * recording one frame per sweep rather than three.
 */
export class ModeService {
    private interval?: Timer;
    private sweeping = false;

    /* A sweep that outlasts its interval costs the next one, and every mode
     * then ticks slower than it declared. Silent otherwise - see LagMonitor. */
    private readonly lag = new LagMonitor(config.modes.sweepMs);

    private slots: Slot[] = [];
    /** Which season `slots` were built for. */
    private boundTo: bigint | null = null;
    /** Set by `reload`: the season's mode list changed under the binding. */
    private stale = false;

    /* Modes held off their tick while something undoes their work - see
     * `pause`. */
    private readonly paused = new Set<ModeId>();

    /** Live painter, only while a sweep is in progress. */
    private painter: Painter | null = null;

    /**
     * A size a `relocates` mode asked for, waiting for the sweep to let go of
     * the canvas. See `ModeContext.requestResize`.
     */
    private pendingResize: {
        width: number;
        height: number;
        anchor: CanvasAnchor;
        /* The season it was asked in. A request made in the last second of a
         * season used to survive it - the sweep does nothing between seasons,
         * so nothing drained it - and resize the *next* season's canvas on its
         * first sweep, to a size nobody configured for it. */
        game: bigint;
        // Who asked, so stopping that mode can withdraw it.
        mode: ModeId;
    } | null = null;

    /** What `states()` last answered when it was broadcast, and when. */
    private published: string | null = null;
    private publishedAt = 0;

    private constructor(
        private readonly app: FastifyInstance,
        /** Late-bound: the websocket plugin owns the count, and importing it
         * here would close a cycle through the canvas module. */
        private readonly onlineCount: () => number,
    ) {}

    static create(app: FastifyInstance, onlineCount: () => number) {
        const service = new ModeService(app, onlineCount);

        service.interval = setInterval(
            () => void service.sweep(),
            config.modes.sweepMs,
        );

        return service;
    }

    destroy() {
        clearInterval(this.interval);
    }

    /**
     * The modes this season is running, bound to their contexts.
     *
     * Rebuilt when the *season* changes, not when the game document does:
     * `GameService` replaces `current` on every save, and rebinding on that
     * would throw away `scratch` several times a season - a respawn timer
     * quietly restarting because a recording filename got written.
     */
    public active(): readonly BoundMode[] {
        if (!config.modes.enabled) return [];

        const game = this.app.game;
        if (this.stale || this.boundTo !== game.id) this.rebind();

        return this.slots.map((slot) => slot.bound);
    }

    /**
     * Whether a mode owns the season's canvas size right now.
     *
     * `GameService.expand` asks before letting an admin resize by hand: two
     * authors for one number means the mode's next tick quietly undoes the
     * button, which reads as the button being broken.
     */
    public relocating(): boolean {
        if (!config.modes.enabled) return false;

        this.active();

        return this.slots.some((slot) =>
            slot.bound.def.traits.includes("relocates"),
        );
    }

    /**
     * Forces the next `active()` to rebuild, after the season's modes have
     * changed under us - a mid-season stop or start.
     */
    public reload() {
        this.stale = true;
    }

    private rebind() {
        const game = this.app.game;
        const declared = new Set(
            (game.modes ?? [])
                .filter((entry) => !entry.disabledAt)
                .map((entry) => entry.id),
        );

        /**
         * What each mode already running was remembering.
         *
         * Carried across, and it has to be: a rebind is triggered by *any*
         * mode being switched on or stopped, and the modes that were not
         * touched have no idea it happened. Infection kept its blot in here -
         * dropping it left the mode looking at a canvas covered in its own
         * pixels while believing it had none, so it declared itself extinct
         * and seeded a fresh outbreak, and the old blot sat there for the rest
         * of the season growing not at all.
         *
         * Only within one season. A new one is a blank canvas and every mode
         * starts over, which is what `boundTo` decides below.
         */
        const remembered = new Map(
            this.boundTo === game.id
                ? this.slots.map((slot) => [
                      slot.bound.def.id,
                      { scratch: slot.bound.ctx.scratch, at: slot.nextTickAt },
                  ])
                : [],
        );

        this.stale = false;
        this.boundTo = game.id;
        this.slots = MODE_ORDER.filter((id) => declared.has(id)).map((id) => {
            const entry = (game.modes ?? []).find((mode) => mode.id === id)!;
            const def = MODES[id] as GameMode<unknown>;

            /* A mode that never paints has no reserved author, and asking for
             * one would be a lie about what it does. Zero is unreachable
             * through `paint`, which is only handed out with a real author. */
            const author = systemAuthorFor(id) ?? 0n;

            /* Off the implementation rather than the manifest: `registry.ts`
             * keeps the two in step with `satisfies`, and the definition is
             * the thing actually being bound here. */
            const relocates = def.traits.includes("relocates");

            const overrides = new Set(
                (def.overrides ?? [])
                    .map((other) => systemAuthorFor(other))
                    .filter((value): value is bigint => value !== null),
            );

            const service = this;
            const ctx: ModeContext<unknown> = {
                config: entry.config,
                /* Getters, not snapshots: the document is replaced on every
                 * save and the canvas is swapped wholesale by a resize, and a
                 * mode holding either from bind time would be acting on a
                 * canvas that no longer exists. */
                get game() {
                    return service.app.game;
                },
                get canvas() {
                    return service.app.canvas;
                },
                get online() {
                    return service.onlineCount();
                },
                get log() {
                    return service.app.log;
                },
                author,
                /* The mode's own memory, kept across a rebind within the
                 * season - see `remembered`. Everything else on the context is
                 * rebuilt, so a config edited by an admin takes effect. */
                scratch: remembered.get(id)?.scratch ?? new Map(),
                paint: (pixels) => {
                    if (!service.painter)
                        throw new Error(
                            "ctx.paint() is only available inside onTick",
                        );

                    return service.painter.paint(pixels);
                },
                requestResize: (width, height, anchor) => {
                    /* Checked here rather than trusted from the manifest at
                     * call time: the trait is what says a mode is allowed to
                     * own the season's size, and it is exclusive, so this is
                     * also what stops two modes fighting over one number. */
                    if (!relocates)
                        throw new Error(
                            `mode "${id}" may not resize the canvas without the "relocates" trait`,
                        );

                    service.pendingResize = {
                        width,
                        height,
                        anchor,
                        game: service.app.game.id,
                        mode: id,
                    };
                },
            };

            return {
                bound: { def, ctx },
                author,
                overrides,
                /* Rounded up to the sweep: a mode asking for less than the
                 * resolution would otherwise fire every sweep and quietly run
                 * faster than it declared.
                 *
                 * The season's own `tickMs` first - the manifests make it an
                 * admin setting, "less often, bigger steps". Only the
                 * implementation's default used to be read, so a mode set to
                 * tick once a minute still ticked every second, and infection,
                 * which sizes each step by its configured `tickMs`, grew sixty
                 * times faster than it was told to. */
                tickMs: Math.max(
                    configuredTickMs(entry.config) ??
                        def.tickMs ??
                        config.modes.sweepMs,
                    config.modes.sweepMs,
                ),
                /* Carried too, or a mode could be made to tick faster than it
                 * declared by switching another one on and off. */
                nextTickAt: remembered.get(id)?.at ?? 0,
            };
        });
    }

    // -- lifecycle ---------------------------------------------------------

    /** A fresh season: blank canvas, no state to recover. */
    public start() {
        // Whatever the last season asked for is not this one's business.
        this.pendingResize = null;
        /* Bound by game id, and a pre-scheduled first season is `current`
         * - and bound - from boot, under the same id it starts with: its
         * modes as they were at boot, not as an edit since left them. */
        this.reload();
        this.forEach((slot) => slot.bound.def.onStart?.(slot.bound.ctx));
    }

    /**
     * After the recording has been replayed. Modes rebuild whatever they hold
     * from the canvas; nothing here may paint.
     */
    public recover() {
        this.forEach((slot) => slot.bound.def.onRecover?.(slot.bound.ctx));
    }

    /** The canvas changed size. */
    public expand() {
        this.forEach((slot) => slot.bound.def.onExpand?.(slot.bound.ctx));
    }

    public end() {
        // See `pendingResize`.
        this.pendingResize = null;
        this.forEach((slot) => slot.bound.def.onEnd?.(slot.bound.ctx));
    }

    /**
     * Stops one mode on a live season and decides what becomes of its pixels.
     *
     * `freeze` leaves them exactly where they are, owned by a mode that is no
     * longer running - fastest, and right when the plan is to work out what
     * happened before deciding. `release` hands them back to nobody, which
     * leaves the canvas in a state players can act on and the recording in one
     * that still adds up.
     *
     * Either way the mode's entry stays on the game document: a season has to
     * remember what it was played under.
     */
    public async stop(
        id: ModeId,
        behaviour: "freeze" | "release",
    ): Promise<number> {
        const slot = this.slots.find((entry) => entry.bound.def.id === id);

        /* Read before the reload, since that is what drops the binding this
         * needs the author from. */
        const author = slot?.author ?? systemAuthorFor(id);

        this.reload();

        /* A size the stopped mode asked for and the sweep has not carried out
         * yet would otherwise still fire, for a mode that is no longer
         * running. */
        if (this.pendingResize?.mode === id) this.pendingResize = null;

        if (behaviour === "freeze" || !author) return 0;

        return this.app.canvas.exclusive(async () => {
            /* The guard every other mode writer has. `disableMode` checked the
             * status before an awaited save, and `end()` can seal the season
             * in that gap: released here, the pixels changed a canvas whose
             * archive and footer checksum were already final, and the deltas
             * describing it were dropped for want of a file handle. `end()`
             * flips the status inside this same lock, so reading it here is
             * enough - the same test `paintDue` makes. */
            if (this.app.game.status !== GameStatus.Running) return 0;

            return releasePixels(this.app.canvas, author);
        });
    }

    /**
     * Holds a mode off its tick without stopping it, for as long as its
     * pixels are being reverted - see `GameService.disableMode`.
     *
     * A revert takes seconds to minutes on a real season and the mode kept
     * painting through it. Its writes go through `setPixel`, so the revert's
     * `watchWrites` took them for players' placements and left them, and the
     * release that follows then stripped their author: up to a few thousand
     * ownerless pixels over the art the revert was meant to bring back, with
     * no way left to target them. In memory only - nothing about the season
     * changes, and `unpause` undoes it.
     */
    public pause(id: ModeId) {
        this.paused.add(id);
    }

    public unpause(id: ModeId) {
        this.paused.delete(id);
    }

    /**
     * Brings one mode into a season that is already under way - a mode just
     * added, or one being started again after a stop.
     *
     * `onRecover`, not `onStart`. The distinction is the whole of what makes
     * this safe: `onStart` means "the canvas is blank, begin", which is not
     * true here, while `onRecover` means "rebuild yourself from this canvas",
     * which is exactly the question. It is the same call a restart makes, so
     * no mode needs anything special written for this path.
     *
     * What that gives depends on how the mode was stopped, and the difference
     * is worth being plain about: after `freeze` its pixels are still its own
     * and it picks up where it left off, whereas after `release` they belong
     * to nobody and there is nothing to find - Infection would start over with
     * a fresh outbreak rather than reclaiming the old blot.
     */
    public resume(id: ModeId) {
        this.reload();
        this.active();

        const slot = this.slots.find((entry) => entry.bound.def.id === id);
        if (!slot) return;

        try {
            slot.bound.def.onRecover?.(slot.bound.ctx);
        } catch (err) {
            this.app.log.error({ err, mode: id }, "mode.resume_failed");
        }
    }

    // -- what the client is told ------------------------------------------

    /**
     * What every running mode has to say for itself, for `GameState.modes`.
     *
     * The list itself is the message when a mode has nothing to publish: a
     * client compares it against what it was holding, and a mode that appeared
     * or vanished is a mode switched on or stopped mid-season.
     */
    public states(): ModeState[] {
        if (!config.modes.enabled) return [];

        this.active();

        return this.slots.map((slot) => {
            const id = slot.bound.def.id;

            try {
                return { id, ...slot.bound.def.publicState?.(slot.bound.ctx) };
            } catch (err) {
                /* One mode failing to describe itself must not cost the others
                 * their entry, and least of all cost the broadcast its game
                 * state - the same rule `forEach` follows for a mode's turn. */
                this.app.log.error({ err, mode: id }, "mode.state_failed");
                return { id };
            }
        });
    }

    /**
     * Broadcasts the game state if the modes are saying something new, at most
     * once per `statePushMs`.
     *
     * The whole `GameState` rather than a payload of only `modes`: every field
     * on it is optional, so a partial one is legal on the wire but ambiguous
     * to read - clients tell a full payload from a heartbeat by whether
     * `canvas` is on it, and a third shape would make that test wrong rather
     * than incomplete.
     *
     * Change is measured against what was last *sent*, not last computed, so a
     * value that wobbles and comes back within one window stays off the wire.
     */
    private pushState(now: number) {
        let next: string;
        try {
            next = JSON.stringify(this.states());
        } catch (err) {
            this.app.log.error({ err }, "mode.state_failed");
            return;
        }

        if (next === this.published) return;
        if (now - this.publishedAt < config.modes.statePushMs) return;

        this.published = next;
        this.publishedAt = now;

        this.app.games.broadcastState();
    }

    /** Announces writes made by anything other than a sweep. */
    public notify(ids: ReadonlySet<number>) {
        if (!ids.size) return;

        this.forEach((slot) => slot.bound.def.onPlaced?.(slot.bound.ctx, ids));
    }

    /**
     * Runs `run` for each active mode, and never lets one mode's failure stop
     * the others: a mode is a season's rules, not the server, and one throwing
     * should cost that mode its turn rather than take the tick down.
     */
    private forEach(run: (slot: Slot) => void) {
        if (!config.modes.enabled) return;

        this.active();

        for (const slot of this.slots) {
            try {
                run(slot);
            } catch (err) {
                this.app.log.error(
                    { err, mode: slot.bound.def.id },
                    "mode.failed",
                );
            }
        }
    }

    // -- the sweep ---------------------------------------------------------

    private async sweep() {
        // A sweep can outlast its interval - see GameService.tick.
        if (this.sweeping) return this.lag.skip();
        this.sweeping = true;

        const startedAt = Date.now();

        try {
            if (!config.modes.enabled) return;
            /* Between seasons the canvas is frozen and still being served; a
             * mode painting on it would edit a finished season's artwork. */
            if (this.app.game.status !== GameStatus.Running) return;

            const now = Date.now();

            await this.paintDue(now);

            /* Outside `paintDue`, and that is the whole point: resizing takes
             * the same `exclusive()` hold the sweep just released, so asking
             * for it from inside a tick would have the canvas wait on itself
             * forever. See `ModeContext.requestResize`. */
            await this.applyResize();

            /* After the painting, so what is published is what the sweep just
             * did rather than what it was about to do - and outside it, since
             * a mode that never paints still has state to announce. */
            this.pushState(now);
        } catch (err) {
            this.app.log.error({ err }, "mode.sweep_failed");
        } finally {
            this.painter = null;
            this.sweeping = false;

            const behind = this.lag.done(startedAt, Date.now());
            if (behind) this.app.log.warn(behind, "mode.sweep_behind");
        }
    }

    /**
     * Carries out a size a mode asked for during the sweep.
     *
     * Cleared before the work rather than after, so a resize that throws is
     * not retried on every sweep for the rest of the season - the mode will
     * ask again on its next tick if it still wants to, and that is the version
     * that reflects what the canvas looks like now.
     */
    private async applyResize() {
        const wanted = this.pendingResize;
        this.pendingResize = null;

        if (!wanted) return;

        /* See `pendingResize.game`. `resizeCanvas` checks it again, and its
         * lock re-checks that the season it captured is still the live one. */
        if (wanted.game !== this.app.game.id) return;

        /* Nor for a mode stopped since it asked - `stop()` withdraws its
         * request, and this is the same rule read off the document. */
        const asking = (this.app.game.modes ?? []).find(
            (mode) => mode.id === wanted.mode,
        );
        if (!asking || asking.disabledAt) return;

        const canvas = this.app.canvas;
        if (wanted.width === canvas.width && wanted.height === canvas.height)
            return;

        try {
            await this.app.games.resizeCanvas(
                wanted.width,
                wanted.height,
                wanted.anchor,
                { gameId: wanted.game },
            );
        } catch (err) {
            this.app.log.error(
                { err, canvas: `${wanted.width}x${wanted.height}` },
                "mode.resize_failed",
            );
        }
    }

    /** Gives every mode whose turn has come its turn, in one exclusive hold. */
    private async paintDue(now: number) {
        const isDue = (slot: Slot) =>
            slot.bound.def.onTick !== undefined &&
            now >= slot.nextTickAt &&
            !this.paused.has(slot.bound.def.id);

        this.active();
        if (!this.slots.some(isDue)) return;

        const painter = new Painter(
            this.app.canvas,
            config.modes.maxPixelsPerSweep,
            this.app.stats?.live,
        );

        const written = await this.app.canvas.exclusive(async () => {
            /* Again, inside the lock. `sweep()` already asked before calling
             * here, but that answer went stale the moment this task joined the
             * queue: `GameService.end()` seals the recording and flips the
             * status inside this same lock, so a sweep queued behind it would
             * paint a season whose file handle is already null. The pixels
             * would reach every client and then be dropped by the next flush,
             * leaving the between-seasons canvas showing artwork its own
             * archive, footer checksum and season stats never saw.
             *
             * `writable` for the window where `end()` sealed the file but its
             * status write failed - see `pixel.op.ts`'s same check. */
            const recording = this.app.canvas.recording;
            if (
                this.app.game.status !== GameStatus.Running ||
                (recording && !recording.writable)
            )
                return new Set<number>();

            /* Which modes are due is decided here too, not before queueing:
             * a `stop()` landing while this waited for the lock left a stopped
             * mode in the list, and its tick could still ask for a resize that
             * the sweep then carried out. */
            this.active();
            const due = this.slots.filter(isDue);

            this.painter = painter;

            for (const slot of due) {
                slot.nextTickAt = now + slot.tickMs;

                painter.bind(slot.author, slot.overrides);
                try {
                    slot.bound.def.onTick!(slot.bound.ctx);
                } catch (err) {
                    this.app.log.error(
                        { err, mode: slot.bound.def.id },
                        "mode.tick_failed",
                    );
                }
            }

            this.painter = null;

            return painter.commit();
        });

        if (!written.size) return;

        this.publish(written);
        this.notify(written);
    }

    /**
     * Sends a sweep's pixels out as `Batch` frames.
     *
     * Not one envelope per pixel: a sweep is scattered pixels changing at
     * once, which is exactly what `common.v1.Batch` was added for.
     */
    private publish(ids: ReadonlySet<number>) {
        const canvas = this.app.canvas;

        for (const frame of chunk([...ids], BROADCAST_CHUNK)) {
            broadcast(
                Envelope.encode({
                    id: 0,
                    timestamp: Date.now(),
                    server: {
                        batch: {
                            pixels: frame.map((key) => ({
                                x: unpackX(key),
                                y: unpackY(key),
                                color: canvas.getColor(
                                    unpackX(key),
                                    unpackY(key),
                                ),
                            })),
                        },
                    },
                }).finish(),
            );
        }
    }
}
