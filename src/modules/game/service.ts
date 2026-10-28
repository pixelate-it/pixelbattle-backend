import type { FastifyInstance } from "fastify";
import Long from "long";
import { config } from "@core/config";
import { toJsonb } from "@core/database";
import { LagMonitor, SerialQueue, snowflake } from "@utils";
import { broadcast } from "@core/websocket";
import { Envelope, GameStatus as ProtoGameStatus } from "@proto";
import {
    resetReplaySessions,
    revertPixels,
    type CanvasAnchor,
    type CanvasService,
} from "@modules/canvas";
import {
    checkJoinSize,
    systemAuthorFor,
    type ModeStopBehaviour,
} from "@modules/modes";
import { GameStatus, type GameModeConfig, type MongoGame } from "./entity";
import type { ModeId } from "@shared";
import { EventStatus, GameEvents } from "./discord";
import {
    CanvasShrinkError,
    InvalidGameStateError,
    ModeResizeRequiredError,
} from "./errors";
import { RollbackUnavailableError } from "@modules/canvas/errors";

/** Fields an admin may supply when scheduling a game. */
export interface GameDraft {
    name?: string;
    cooldown?: number;
    width?: number;
    height?: number;
    /** Where the canvas starts. Zero unless an admin says otherwise. */
    minX?: number;
    minY?: number;
    startsAt: Date;
    endsAt?: Date | null;
    tagsEnabled?: boolean;
    /** Already validated and normalised by `resolveModeConfigs`. */
    modes?: GameModeConfig[];
}

/** Fields an admin may change on an existing game. */
export type GameEdit = Partial<
    Pick<
        MongoGame,
        "name" | "cooldown" | "startsAt" | "endsAt" | "tagsEnabled" | "modes"
    >
>;

/**
 * `Partial<MongoGame>` -> the shape `games.updateOne` actually wants.
 * `modes` is the only field the two disagree on - a real array here, a
 * `JSON.stringify`d string for the JSONB column there - so this is the one
 * place `save()` and `edit()`, the two places a change reaches the
 * database, don't have to each remember that.
 */
function serializeModesForUpdate<T extends { modes?: GameModeConfig[] }>(
    changes: T,
): Omit<T, "modes"> & { modes?: string } {
    const { modes, ...rest } = changes;

    return {
        ...rest,
        ...(modes !== undefined ? { modes: toJsonb(modes) } : {}),
    };
}

/**
 * Reads a stored timestamp that may not be a `Date`.
 *
 * The dates inside `MongoGame.modes` are the only ones this service reads out
 * of a *nested* document, and a nested value is the one nothing checks: the
 * schema does not describe it, `resolveModeConfigs` never sees it, and a
 * document written by an older build - or by hand, which is how a season gets
 * fixed at two in the morning - keeps whatever shape it was given. Epoch
 * milliseconds compare correctly against a `Date` and then throw the moment
 * anything asks them to format themselves, which is how this was found: a log
 * line inside `expireTrials` took down the whole tick, and with it every
 * season start and end, for as long as one such entry existed.
 */
function timestamp(value: Date | number | null | undefined): Date | null {
    if (value === null || value === undefined) return null;

    return value instanceof Date ? value : new Date(value);
}

/* How long destroy() waits for a tick in flight. Well inside the 9s
 * `app.close()` is given, leaving the final sync its own 7.5s. */
const DESTROY_WAIT_MS = 1_000;

const STATUS_TO_PROTO: Record<GameStatus, ProtoGameStatus> = {
    [GameStatus.Scheduled]: ProtoGameStatus.GAME_STATUS_SCHEDULED,
    [GameStatus.Running]: ProtoGameStatus.GAME_STATUS_RUNNING,
    [GameStatus.Ended]: ProtoGameStatus.GAME_STATUS_ENDED,
    [GameStatus.Cancelled]: ProtoGameStatus.GAME_STATUS_CANCELLED,
};

/**
 * Owns the game schedule and the lifecycle transitions that follow from it.
 *
 * The database is the source of truth; Discord is a mirror. A tick starts
 * games whose time has come, ends games whose time is up, and retries any
 * Discord push that failed earlier.
 */
export class GameService {
    private interval?: Timer;
    private canvas?: CanvasService;
    private readonly events: GameEvents;

    /* A tick awaits canvas work and Discord round-trips, either of which can
     * outlast config.game.tickMs - and two ticks racing on the same due game
     * would start it twice. */
    private ticking = false;

    // See destroy().
    private stopped = false;

    // The tick in flight, if any - what destroy() waits for.
    private tickRun: Promise<void> = Promise.resolve();

    /* The game `start()` is between deciding to start and claiming. Ending the
     * running season comes first and takes as long as a flush, a seal, a
     * database write and a Discord round trip - and a cancel or a rescheduling
     * of the game landing inside that used to make the claim miss, leaving the
     * old season sealed and nothing running. Refused while this is set; the
     * admin gets a 409 rather than a dead canvas. Single process, so in memory
     * is enough. */
    private starting: bigint | null = null;

    /* The other half of `starting`: games a cancel or a status-conditioned
     * edit is writing right now. Checking `starting` alone was check-then-act -
     * a cancel whose UPDATE was already on the wire when `start()` began
     * passed it, `start()`'s re-read (served from the repository cache) still
     * said Scheduled, and the running season was ended for a claim that then
     * missed. Both sides set their own flag and test the other's in one
     * synchronous turn, so exactly one of them backs off.
     *
     * Counted, not a set: a cancel and an edit of one game can be in flight
     * together, and the first to settle must not release the other's hold. */
    private readonly transitioning = new Map<bigint, number>();

    private holdTransition(id: bigint) {
        this.transitioning.set(id, (this.transitioning.get(id) ?? 0) + 1);
    }

    private releaseTransition(id: bigint) {
        const held = (this.transitioning.get(id) ?? 1) - 1;
        if (held > 0) this.transitioning.set(id, held);
        else this.transitioning.delete(id);
    }

    /* A tick that outlasts its interval costs the next one, and with it the
     * resolution of every start, end and trial expiry - see LagMonitor. */
    private readonly lag = new LagMonitor(config.game.tickMs);

    /* Failed Discord creates per game, so a permanently-rejected one stops
     * being retried. Cleared on success; bounded by the schedule's size. */
    private readonly eventAttempts = new Map<bigint, number>();
    private static readonly maxEventAttempts = 5;

    /* The same, for deletes of a cancelled game's event - see
     * `reconcileCancelledEvents`. */
    private readonly cancelAttempts = new Map<bigint, number>();

    /* Games whose Discord event is being created right now, by `schedule()`
     * or by the tick's retry. Each skips a game the other holds. */
    private readonly eventsInFlight = new Set<bigint>();

    /* enableMode/disableMode each read `this.current.modes`, build the whole
     * array from it and write it back wholesale - no conditional-update
     * idiom exists for a JSONB array the way there is for `status`. Serial
     * ordering is what keeps two concurrent calls from one reading the other
     * clean out from under it; see exclusive() on CanvasService for the same
     * pattern - backed by the same shared SerialQueue for that reason. */
    private readonly modesQueue = new SerialQueue();

    private serializeModeChange<T>(task: () => Promise<T>): Promise<T> {
        return this.modesQueue.run(task);
    }

    /**
     * The game whose canvas is currently in memory. Stays pointed at the last
     * Ended game between seasons - that is what keeps the finished artwork
     * served while placement is rejected.
     */
    public current!: MongoGame;

    private constructor(private readonly app: FastifyInstance) {
        this.events = new GameEvents(app.log);
    }

    static async create(app: FastifyInstance) {
        const service = new GameService(app);

        service.current = await service.resolveCurrent();

        return service;
    }

    /**
     * Arms the scheduler. Called once the canvas and its recording exist,
     * since starting a game has to reset one and roll the other.
     */
    public async attach(canvas: CanvasService) {
        this.canvas = canvas;

        /* Only start() names the recording a game owns, so a season that
         * became current without passing through it - the boot bootstrap, a
         * document predating the field - carries none. That is not a cosmetic
         * gap: the aggregation job reads the season's own `recording` and
         * nothing else, so such a season ends as statsError "no_recording"
         * with nothing to show for however long it ran.
         *
         * The canvas' recording is by definition the one this season is being
         * played on - recover() refuses a file belonging to another game and
         * rolls a fresh one - so it is the name to adopt.
         *
         * Adopted when the row names a *different* file too, not only none.
         * Boot recovers the file the row names (RecordingMeta.recording), so a
         * row left pointing at a file recover() refused would have every later
         * boot refuse it again and roll yet another fresh file, each one
         * orphaning the deltas of the last. */
        const rolling = canvas.recording?.filename ?? null;

        if (
            this.current.status === GameStatus.Running &&
            rolling &&
            this.current.recording !== rolling
        ) {
            this.app.log.warn(
                { game: this.current.id.toString(), recording: rolling },
                "game.recording_adopted",
            );

            this.claimCurrent(
                await this.save(this.current.id, { recording: rolling }),
            );
        }

        /**
         * The recording is the authority on canvas size, and the document is
         * its mirror.
         *
         * This used to reconcile "only upwards", on the grounds that a canvas
         * could only grow, so whichever source was larger had to be the one
         * that saw the expansion - a canvas that came back smaller was
         * regrown, never written back. A `relocates` mode cuts the canvas down
         * as part of how its season is played, and under that rule every
         * restart would have inflated it back to its historical maximum.
         *
         * So: follow the canvas, in both directions, exactly as the origin
         * already does. `recover()` replays the file in order and ends at the
         * last keyframe in it, which *is* the sequence of sizes the season
         * actually had.
         *
         * The cost, accepted deliberately: "the canvas shrank because it was
         * meant to" is no longer distinguishable from "the recording lost its
         * tail". What bounds it is that a keyframe is written on every size
         * change, deltas are fsynced per flush, and `recover()` truncates at
         * the last chunk that parsed - so a lost tail costs at most one
         * `syncTime`. Logged loudly rather than repaired, because repairing it
         * would mean guessing which of the two happened.
         */
        const stored = `${this.current.width}x${this.current.height}`;
        const recovered = `${canvas.width}x${canvas.height}`;

        if (
            canvas.width !== this.current.width ||
            canvas.height !== this.current.height
        ) {
            this.app.log.warn(
                { game: this.current.id.toString(), stored, recovered },
                "game.canvas_size_followed",
            );

            this.claimCurrent(
                await this.save(this.current.id, {
                    width: canvas.width,
                    height: canvas.height,
                }),
            );
        }

        /* The corner follows the canvas unconditionally, unlike the size just
         * above - not "only outwards", because it is not a measure of how much
         * canvas there is but a statement of where it sits. A canvas that came
         * back regrown top-left has its corner back at the origin, and keeping
         * the stored one would describe a canvas nobody has. The database is
         * the mirror here; it has its own copy only so GET /game can answer
         * for a season that is no longer loaded. */
        if (
            canvas.minX !== this.current.minX ||
            canvas.minY !== this.current.minY
        ) {
            this.app.log.warn(
                {
                    game: this.current.id.toString(),
                    stored: `${this.current.minX},${this.current.minY}`,
                    recovered: `${canvas.minX},${canvas.minY}`,
                },
                "game.canvas_corner_reconciled",
            );

            this.claimCurrent(
                await this.save(this.current.id, {
                    minX: canvas.minX,
                    minY: canvas.minY,
                }),
            );
        }

        this.interval = setInterval(() => this.tick(), config.game.tickMs);
    }

    /**
     * Stops the scheduler, for good.
     *
     * Also called by the canvas plugin's `onClose`, *before* its final sync
     * and close of the recording: Fastify closes plugins in reverse order, so
     * this plugin's own hook ran after the recording was already closed, and
     * a tick landing in between could `end()` a season - `finalize()` silently
     * does nothing without a file handle - and mark it Ended with no footer,
     * or `start()` one and roll a fresh recording into a shutdown. Clearing
     * the interval stops new ticks; `stopped` is what a tick already in
     * flight checks once it reaches the canvas lock.
     *
     * And waits for that tick, briefly. A `start()` that had already claimed
     * its game backs off at the lock by writing the status back - a database
     * write nothing else awaited, so it could land after the repository
     * plugin had destroyed the pool, and the game stayed `Running` with no
     * recording: the next boot adopted it as a season that never had its
     * modes started or its live stats reset. Bounded, inside the shutdown's
     * own budget; the caller still runs its final sync either way.
     */
    async destroy() {
        this.stopped = true;
        clearInterval(this.interval);

        await Promise.race([this.tickRun, Bun.sleep(DESTROY_WAIT_MS)]);
    }

    // -- scheduling ------------------------------------------------------

    private tick(): Promise<void> {
        if (this.stopped) return Promise.resolve();
        if (this.ticking) {
            this.lag.skip();
            return Promise.resolve();
        }
        this.ticking = true;

        this.tickRun = this.runTick();
        return this.tickRun;
    }

    private async runTick() {
        const startedAt = Date.now();

        try {
            const now = new Date();

            await this.saveUnsavedWindow();
            if (this.strandedStart !== null)
                await this.unstrandStart(this.strandedStart);

            if (
                this.current.status === GameStatus.Running &&
                this.current.endsAt &&
                this.current.endsAt <= now
            ) {
                await this.end(this.current);
            }

            const [due] = await this.app.repository.games.findDue(now);
            if (due) await this.start(due);

            await this.expireTrials(now);
            await this.reconcileEvents(now);
            await this.reconcileCancelledEvents();
        } catch (err) {
            this.app.log.error({ err }, "game.tick_failed");
        } finally {
            this.ticking = false;

            const behind = this.lag.done(startedAt, Date.now());
            if (behind) this.app.log.warn(behind, "game.tick_behind");
        }
    }

    /**
     * Retries the window write a resize still owes the running game's row
     * (see `writeWindow`). Failure is logged and left for the next tick rather
     * than thrown: an outage would otherwise hold up every season start
     * behind it.
     */
    private async saveUnsavedWindow() {
        const id = this.unsavedWindow;
        if (id === null) return;

        try {
            await this.writeWindow(id);
        } catch (err) {
            this.app.log.warn(
                { err, game: id.toString() },
                "game.resize_save_retry_failed",
            );
        }
    }

    /**
     * Writes the canvas' window onto the running game's row - the one write a
     * resize owes the database (`unsavedWindow`). Throws if the write does.
     *
     * Off the canvas lock. It used to run under it, from `resizeCanvas` and
     * from every tick while a write was owed, so a database that answered
     * slowly - up to the pool's 10s connection timeout - held up the flushes
     * and the 1s mode sweeps, none of which need the database at all.
     *
     * Safe without the lock for three reasons. The window is read in one
     * synchronous turn, and a resize changes it in one too, so the read is
     * never of a canvas halfway through one. The write is conditional on the
     * season still running, and `end()` writes the window itself while one is
     * owed, so a write that loses to the seal changes nothing. And a resize
     * landing during the round trip bumps `windowVersion`, which keeps the
     * debt open for the newer window instead of clearing it on the older one.
     */
    private async writeWindow(id: bigint) {
        const canvas = this.requireCanvas();

        /* Nothing left to owe it to: `end()` writes the window with the
         * status, and a different game means this one is over. */
        if (
            this.current.id !== id ||
            this.current.status !== GameStatus.Running
        ) {
            if (this.unsavedWindow === id) this.unsavedWindow = null;
            return;
        }

        const version = this.windowVersion;
        const seq = this.nextWriteSeq();
        const updated = await this.app.repository.games.updateOne(
            { id, status: GameStatus.Running },
            this.canvasWindow(canvas),
        );

        if (this.unsavedWindow === id && this.windowVersion === version)
            this.unsavedWindow = null;
        if (updated) this.publishCurrent(updated, seq);
    }

    /**
     * Puts a game whose start failed back to Scheduled - see the unwind in
     * `startClaimed`. Never throws: a failure is remembered in
     * `strandedStart` and retried by the next tick.
     *
     * The unwind runs while the database may be the very thing that failed,
     * so this write failing with it is the likely case, not the rare one. It
     * used to be logged and forgotten, which left the row Running while
     * `current` had gone back to the season before: `findDue()` skipped it,
     * the end-check never looked at it, and every later start hit
     * `games_one_running_uidx` until a restart.
     *
     * Conditional on Running, and skipped once the game is `current` and
     * Running again - a later start of the same game must not be undone by a
     * stale retry. The status matters: a pre-scheduled first season is
     * `current` before it ever starts, so the unwind puts that same game back
     * as `current` and the id alone read as "already started" - the row was
     * left Running under a Scheduled `current`, and nothing ever retried it.
     */
    private async unstrandStart(id: bigint) {
        if (
            this.current.id === id &&
            this.current.status === GameStatus.Running
        ) {
            if (this.strandedStart === id) this.strandedStart = null;
            return;
        }

        try {
            await this.app.repository.games.updateOne(
                { id, status: GameStatus.Running },
                { status: GameStatus.Scheduled, startedAt: null },
            );

            if (this.strandedStart === id) this.strandedStart = null;
        } catch (err) {
            this.strandedStart = id;
            this.app.log.error(
                { err, game: id.toString() },
                "game.start_rollback_failed",
            );
        }
    }

    /** The part of the plane the canvas covers, as a game row stores it. */
    private canvasWindow(canvas: CanvasService) {
        return {
            width: canvas.width,
            height: canvas.height,
            minX: canvas.minX,
            minY: canvas.minY,
        };
    }

    /**
     * Switches off any mode whose trial window has run out.
     *
     * The tick's resolution is `config.game.tickMs`, so a trial ends within a
     * quarter of a minute of its deadline rather than on it - which is right
     * for something measured in hours and stated to nobody as a countdown.
     *
     * One at a time, and re-read from `current` each round, because
     * `disableMode` writes the document and replaces it.
     */
    private async expireTrials(now: Date) {
        for (;;) {
            /* Only a running season has a mode to switch off. Between seasons
             * `current` is the last one to end, whose trial was still on when
             * it did - and `disableMode` refuses anything not Running, so
             * every tick of the gap logged an expiry and did nothing. */
            if (this.current.status !== GameStatus.Running) return;

            const due = (this.current.modes ?? []).find((mode) => {
                const until = timestamp(mode.trialUntil);

                return !mode.disabledAt && until !== null && until <= now;
            });

            if (!due) return;

            this.app.log.warn(
                {
                    game: this.current.id.toString(),
                    mode: due.id,
                    trialUntil: timestamp(due.trialUntil)?.toISOString(),
                },
                "game.mode_trial_expired",
            );

            /* Released rather than frozen: a trial ending has to leave the
             * canvas in a state players can act on, and pixels belonging to a
             * mode that is no longer running are the one thing nobody can. */
            const result = await this.disableMode(due.id, "release");

            /* Only reachable if the entry was already disabled, which the
             * filter rules out - but a `null` here would otherwise be an
             * endless loop rather than a bug that shows up. */
            if (!result) return;

            this.broadcastState();
        }
    }

    /**
     * Retries Discord pushes that failed when the game was created.
     *
     * Two things bound the retrying, because a tick that hammers a doomed
     * request every 15s for a whole season is worse than no mirror at all:
     * games whose start time has already passed are skipped outright (Discord
     * refuses a scheduled event starting in the past, so those can only ever
     * fail), and everything else gives up after `maxEventAttempts`.
     */
    private async reconcileEvents(now: Date) {
        const pending =
            await this.app.repository.games.findMissingDiscordEvent();

        for (const game of pending) {
            if (game.startsAt <= now) continue;

            const attempts = this.eventAttempts.get(game.id) ?? 0;
            /* Left in the map rather than deleted once exhausted: a game
             * that permanently failed stays in `findMissingDiscordEvent()`'s
             * result for as long as it's pending (which can be weeks, for a
             * pre-scheduled season), and deleting the entry here would read
             * as 0 again on the very next tick - retrying a doomed request
             * forever instead of actually giving up, which is exactly what
             * this cap exists to prevent (see this function's own doc
             * comment). The map grows by one entry per game that ever
             * permanently fails over the process's whole lifetime - bounded
             * by how many games this process ever schedules, not worth
             * trading a real retry storm to avoid. */
            if (attempts >= GameService.maxEventAttempts) continue;

            // Being created by `schedule()` right now - see `eventsInFlight`.
            if (this.eventsInFlight.has(game.id)) continue;

            this.eventsInFlight.add(game.id);
            try {
                /* Again, now that it is held: the list was read before an
                 * earlier game's Discord round trip, and `schedule()` can have
                 * created this one's event and let go of it meanwhile - a
                 * second create would then overwrite the first id and leave
                 * that event on the guild for good. */
                const fresh = await this.app.repository.games.findById(game.id);
                if (
                    !fresh ||
                    fresh.discordEventId !== null ||
                    (fresh.status !== GameStatus.Scheduled &&
                        fresh.status !== GameStatus.Running)
                )
                    continue;

                const discordEventId = await this.events.create(fresh);

                if (!discordEventId) {
                    this.eventAttempts.set(game.id, attempts + 1);
                    continue;
                }

                this.eventAttempts.delete(game.id);

                /* The list above was read before the Discord round trip, and
                 * a cancel can land inside it - the event would then announce
                 * a game that is not going to happen. Only a still-Scheduled
                 * game keeps it. */
                const seq = this.nextWriteSeq();
                const saved = await this.saveEventId(
                    { ...fresh, discordEventId },
                    () =>
                        this.app.repository.games.updateOne(
                            { id: game.id, status: GameStatus.Scheduled },
                            { discordEventId },
                        ),
                );

                /* Counted against the cap like a failed create: the reset
                 * above assumed the round trip was over, and a save that
                 * keeps failing would otherwise create and cancel an event
                 * on every tick with nothing to stop it. */
                if (saved === undefined) {
                    this.eventAttempts.set(game.id, attempts + 1);
                    continue;
                }
                if (!saved) {
                    await this.events.cancel({ ...fresh, discordEventId });
                    continue;
                }

                this.publishCurrent(saved, seq);
                await this.syncEditedEvent(fresh, saved);
            } finally {
                this.eventsInFlight.delete(game.id);
            }
        }
    }

    /**
     * Records an event id Discord just handed back. `undefined` when the
     * write threw: the row still says it has no event, so the next tick
     * creates another - and nothing would ever delete this one. It is
     * cancelled here instead, and the retry starts clean - unless the row
     * shows the write committed after all, which is then a success.
     */
    private async saveEventId(
        withEvent: MongoGame,
        write: () => Promise<MongoGame | null>,
    ): Promise<MongoGame | null | undefined> {
        try {
            return await write();
        } catch (err) {
            this.app.log.error(
                { err, game: withEvent.id.toString() },
                "game.event_id_save_failed",
            );

            /* The error can arrive after COMMIT (a connection dropped on the
             * way back), and cancelling then would leave the row pointing at
             * a cancelled event that `findMissingDiscordEvent` never lists
             * again. Two keys, so this is a real read, not the cache. If it
             * cannot tell either, cancel: an orphaned live event is the worse
             * of the two, since the next tick would create a second one. */
            const landed = await this.app.repository.games
                .findOne({
                    id: withEvent.id,
                    discordEventId: withEvent.discordEventId,
                })
                .catch(() => null);
            if (landed) return landed;

            await this.events.cancel(withEvent);
            return undefined;
        }
    }

    /**
     * Pushes an edit that landed while an event was being created. That
     * edit's own `events.update` found no event id and did nothing, so the
     * event went out with the name and times it was created from and was
     * never patched.
     */
    private async syncEditedEvent(createdFrom: MongoGame, saved: MongoGame) {
        if (
            createdFrom.name === saved.name &&
            createdFrom.startsAt.getTime() === saved.startsAt.getTime() &&
            (createdFrom.endsAt?.getTime() ?? null) ===
                (saved.endsAt?.getTime() ?? null)
        )
            return;

        await this.events.update(saved);
    }

    /**
     * Retries deleting the event of a game cancelled while Discord refused
     * the delete. `cancel()` keeps the id when the delete fails, and nothing
     * else ever looks at a Cancelled game, so the event stayed on the guild
     * announcing it. Bounded like `reconcileEvents`.
     */
    private async reconcileCancelledEvents() {
        const leaked =
            await this.app.repository.games.findCancelledWithDiscordEvent();

        for (const game of leaked) {
            const attempts = this.cancelAttempts.get(game.id) ?? 0;
            if (attempts >= GameService.maxEventAttempts) continue;

            if (!(await this.events.cancel(game))) {
                this.cancelAttempts.set(game.id, attempts + 1);
                continue;
            }

            this.cancelAttempts.delete(game.id);
            await this.app.repository.games.updateOne(
                { id: game.id, status: GameStatus.Cancelled },
                { discordEventId: null },
            );
        }
    }

    // -- transitions -----------------------------------------------------

    /** Starts a game: blank canvas at its size, fresh recording, announce. */
    public async start(game: MongoGame) {
        if (this.stopped) return;

        this.starting = game.id;

        try {
            /* A cancel or a rescheduling of this game is in flight - see
             * `transitioning`. The next tick looks again. */
            if (this.transitioning.has(game.id)) {
                this.app.log.warn(
                    { game: game.id.toString() },
                    "game.start_lost_race",
                );

                return;
            }

            await this.startClaimed(game);
        } finally {
            this.starting = null;
        }
    }

    private async startClaimed(game: MongoGame) {
        const canvas = this.requireCanvas();

        /* Read again now that `starting` holds it: the tick found it due a
         * database round trip ago, and a cancel or a new `startsAt` could have
         * landed in that gap. From here on neither can - see `starting`. */
        const due = await this.app.repository.games.findById(game.id);
        if (
            !due ||
            due.status !== GameStatus.Scheduled ||
            due.startsAt > new Date()
        ) {
            this.app.log.warn(
                { game: game.id.toString() },
                "game.start_lost_race",
            );

            return;
        }

        // Only one game is live at a time; wind down whatever is running.
        if (
            this.current.status === GameStatus.Running &&
            this.current.id !== game.id
        ) {
            await this.end(this.current);
        }

        const startedAt = new Date();

        /* Claim the game with the status as part of the filter, not from a
         * prior read: that is what makes "exactly one start" hold against a
         * concurrent tick or an admin route racing us. */
        const started = await this.app.repository.games.updateOne(
            { id: game.id, status: GameStatus.Scheduled },
            { status: GameStatus.Running, startedAt },
        );

        if (!started) {
            this.app.log.warn(
                { game: game.id.toString() },
                "game.start_lost_race",
            );

            return;
        }

        /* Remembered so a failure can put everything back; not yet assigned
         * to `current` - see below. */
        const previous = this.current;

        /* Taken before the canvas is touched, so a failed roll or image
         * build doesn't leave the previous season's own art wiped along with
         * the aborted start - reset() has no undo of its own. */
        const canvasSnapshot = {
            width: canvas.width,
            height: canvas.height,
            minX: canvas.minX,
            minY: canvas.minY,
            colors: canvas.colors,
            pixels: canvas.pixels,
        };

        /* Taken under the lock, just before the live totals are reset - unset
         * means they were never touched and there is nothing to put back. */
        let liveSnapshot:
            ReturnType<FastifyInstance["stats"]["live"]["capture"]> | undefined;

        let filename: string | null;

        try {
            filename = await canvas.exclusive(async () => {
                /* A shutdown began while this waited for the lock - see
                 * destroy(). Nothing has been touched yet; rolling a recording
                 * now would open a file the closing process never seals. */
                if (this.stopped) return null;

                /* Ids queued against the season that just ended, on a canvas
                 * that is about to be blanked and possibly resized. Sending
                 * them would paint last season's pixels onto the new one. */
                this.app.publisher?.clear();

                canvas.reset(started.width, started.height, {
                    x: started.minX ?? 0,
                    y: started.minY ?? 0,
                });

                /* Flipped in this same synchronous turn as reset(), not
                 * before this callback ever ran: `exclusive()` queues this
                 * behind whatever else is pending and its task is itself
                 * scheduled as a microtask, so assigning `current` outside it
                 * left a real window where a placement already in flight
                 * read `Running` against a canvas that still held the
                 * previous season's buffers. Nothing can observe `current`
                 * between reset() and this line - there is no await between
                 * them. */
                this.claimCurrent(started);

                /* Live totals start at zero in this same turn, for the same
                 * reason `current` does: a placement accepted against the new
                 * season between here and a later reset - the image build and
                 * the database save below - was counted and then wiped. */
                liveSnapshot = this.app.stats?.live.capture();
                this.app.stats?.onSeasonStart(started);

                return canvas.recording!.roll({
                    gameId: started.id,
                    name: started.name,
                    cooldown: started.cooldown,
                    startedAt,
                    endsAt: started.endsAt,
                });
            });

            if (filename === null) {
                await this.save(game.id, {
                    status: GameStatus.Scheduled,
                    startedAt: null,
                });

                return;
            }

            await canvas.buildImage({ fresh: true });

            /* Inside the `try`, so a failure here is a failed start like any
             * other. It used to run after it, past the rollback: one database
             * error at this point left a season running with no modes started,
             * no live stats reset and no announcement, for its whole life.
             *
             * Published, not claimed: `current` already became this game
             * under the lock above, and a mode switch or an edit can land
             * while the image builds. Claiming the row this save returned
             * took the newest ticket outright and put the row from before
             * that write back on `current`. */
            const savedSeq = this.nextWriteSeq();
            this.publishCurrent(
                await this.save(game.id, { recording: filename }),
                savedSeq,
            );
        } catch (err) {
            /* Without this the game is stranded: no longer Scheduled so
             * findDue() skips it, and never `current` so the end-check skips
             * it too - only a restart would recover. Put it back and let the
             * next tick retry. */
            this.app.log.error(
                { err, game: game.id.toString() },
                "game.start_failed",
            );

            /* The status write goes back in a `finally`: the unwind below
             * awaits `recording.close()`, and a rejection there (EIO on the
             * datasync) used to skip it entirely and leave the row Running. */
            try {
                await canvas.exclusive(async () => {
                    /* The canvas and `current` go back first, together, with no
                     * await between them - the mirror image of how the forward path
                     * assigns `current` in the same turn as `reset()`.
                     *
                     * `roll()` is awaited inside the first exclusive() block, after
                     * `current` was already flipped to `started` - so a rejection
                     * there (ENOSPC, EMFILE on open) leaves the game reading
                     * `Running` over a freshly blanked canvas. `setPixel` never
                     * takes this lock, so placements carry on: accepted, charged a
                     * cooldown, acked with an authoritative `until`, broadcast. Every
                     * await between that failure and this line was a window where
                     * they were then thrown out by `restoreSnapshot` with nothing
                     * anywhere saying so - the player watched their pixel appear and
                     * vanish, and was still on cooldown for it. */
                    canvas.restoreSnapshot(canvasSnapshot);
                    this.claimCurrent(previous);

                    /* What the live totals held before the reset, heat map
                     * included - between seasons `/stats/heatmap.png` still serves
                     * the ended one, and resetting onto `previous` instead left it
                     * empty until the next season. Placements accepted against the
                     * aborted season are dropped with it, as on the canvas. */
                    if (liveSnapshot)
                        this.app.stats?.live.restore(liveSnapshot);

                    /* After, and awaited: roll() may have already opened and started
                     * writing the new game's recording before the failure. Closing
                     * it here (rather than leaving it dangling until the next
                     * successful start() implicitly does via its own roll()) keeps
                     * `canvas.recording` from naming a file for a game that is no
                     * longer current while the canvas it describes has just been
                     * reverted underneath it. */
                    await canvas.recording?.close();
                });
            } finally {
                await this.unstrandStart(game.id);
            }

            throw err;
        }

        /* Past the last point the start can be rolled back from, so the live
         * totals of the season before will not be restored. */
        this.app.stats?.live.settle();

        this.app.log.info(
            {
                game: this.current.id.toString(),
                name: this.current.name,
                canvas: `${this.current.width}x${this.current.height}`,
                recording: filename,
            },
            "game.started",
        );

        /* A blank canvas is exactly what a mode's onStart is written for, and
         * it has to run before anything can be placed on it. */
        this.app.modes?.start();

        /* Time-travel cursors point at the previous season's recording, and
         * their cached frames are of a canvas that no longer exists. */
        resetReplaySessions();

        /* Clients first: events.update() can sit on a 429 back-off for up to
         * ten seconds, and nobody should wait on Discord to learn the season
         * started. */
        this.broadcastState();
        await this.events.update(this.current, EventStatus.Active);
    }

    /** Ends a game: flush and seal the recording, freeze the canvas. */
    public async end(game: MongoGame) {
        const canvas = this.requireCanvas();

        await canvas.exclusive(async () => {
            /* The shutdown's final sync and close are queued behind this lock
             * as well - see destroy(). Past that point `finalize()` has no
             * file to seal and returns without a word, and the season would
             * be marked Ended with no footer. Left Running instead; the next
             * boot's tick ends it properly. */
            if (this.stopped)
                throw new InvalidGameStateError("The server is shutting down");

            await canvas.flush();

            /* Sealed, not merely closed: this is the one place that knows the
             * season is over rather than that the process is going away. The
             * footer it writes is what lets a later reader tell a finished
             * recording from one whose writer was killed - and what stops the
             * next boot from appending a new season's deltas to it. Flushed
             * first, so the checksum it stamps covers what is on disk. */
            await canvas.recording?.finalize();

            /* Inside the same task as the seal, and this is load-bearing.
             *
             * Every writer that gates on `app.game.status` - `POST
             * /pixels/fill`, a mode sweep, a mode's revert-on-disable - reads
             * it through the `current` getter. With the status flip out here
             * past the lock, the seal and the flip were separated by an awaited
             * DB round trip during which the game still read `Running` over a
             * recording whose file handle was already null: those writers'
             * pixels landed on the live canvas, went out to every client, and
             * were then dropped by `writeChunk` with one
             * `recording.chunk_dropped_no_file_handle` line. The served canvas
             * and the sealed archive disagreed for the rest of the
             * between-seasons window, and the footer's checksum covered
             * neither.
             *
             * Those writers all take this same lock for their own writes, so
             * flipping here means they queue behind it and see `Ended` when
             * their turn comes. They re-check under the lock as well - a guard
             * each rather than a guard shared - because a read taken before
             * queueing is not a fact by the time the task runs. */
            const ended = await this.save(game.id, {
                status: GameStatus.Ended,
                endedAt: new Date(),
                /* A resize whose row write failed is still owed; once Ended,
                 * `saveUnsavedWindow` will no longer write it. */
                ...(this.unsavedWindow === game.id
                    ? this.canvasWindow(canvas)
                    : {}),
            });
            if (this.unsavedWindow === game.id) this.unsavedWindow = null;

            this.claimCurrent(ended);
            this.app.modes?.end();
        });

        this.app.log.info(
            { game: game.id.toString(), name: game.name },
            "game.ended",
        );

        this.broadcastState();
        await this.events.update(this.current, EventStatus.Completed);
    }

    /**
     * Grows the canvas for an admin. Refused while a mode owns the size.
     *
     * A `relocates` mode drives the season's size from its own rules, so an
     * expansion by hand would be a second author for one number - and the
     * mode's next tick would simply move it back, which reads as the button
     * not working.
     */
    public async expand(width: number, height: number, anchor: CanvasAnchor) {
        if (this.app.modes?.relocating())
            throw new InvalidGameStateError(
                "A game mode is in charge of the canvas size this season",
            );

        /* Grow-only, enforced where the canvas is - see `allowShrink`. */
        return this.resizeCanvas(width, height, anchor, {
            allowShrink: false,
        });
    }

    /**
     * Changes the canvas size and carries everything that depends on it -
     * recording keyframe, heat map, modes holding pixel ids, the mirror on the
     * document, the broadcast.
     *
     * Both directions: growing keeps every pixel, cutting destroys whatever
     * falls outside. Which one happens is decided by the numbers, and the two
     * canvas methods refuse the direction they are not for, so a mistake here
     * is an exception rather than lost artwork.
     */
    public async resizeCanvas(
        width: number,
        height: number,
        anchor: CanvasAnchor,
        {
            allowShrink = true,
            gameId,
        }: {
            /* False from `POST /game/expand`. Its route checks grow-only
             * against the canvas as it was when the request arrived, and two
             * expansions in flight both passed that check: 100 -> 200 ran
             * first, and 100 -> 150 then read as a cut of the 200 and
             * destroyed everything outside it. Only checked here, under the
             * lock, is the comparison against the canvas it will apply to. */
            allowShrink?: boolean;
            /* The game the caller asked on behalf of. A mode's request can
             * outlive the season it was made in - see ModeService's
             * `pendingResize` - and must not resize the next one. */
            gameId?: bigint;
        } = {},
    ) {
        const canvas = this.requireCanvas();

        /* Captured before the awaits: a tick starting the next season in the
         * middle of this would otherwise send the new size to whichever game
         * `current` had become. */
        const game = this.current;

        if (gameId !== undefined && gameId !== game.id)
            throw new InvalidGameStateError(
                "The resize was asked for by another season",
            );

        // Only for the log line and the shrink test below.
        const previous = { width: canvas.width, height: canvas.height };

        const shrinking = width < previous.width || height < previous.height;

        const { offset, destroyed, writeFailure, updated } =
            await canvas.exclusive(async () => {
                /* `end()` runs its own flush+finalize inside this same
                 * `exclusive()` queue, strictly before it marks the game Ended in
                 * the database. If that task got here first, the recording's file
                 * handle is already gone and the game this call captured is no
                 * longer the live one - resizing the canvas and persisting a new
                 * size onto it now would write a chunk-less phantom resize onto
                 * an already-sealed season. Re-checked here, right where the
                 * queue hands this task control, rather than only at the top of
                 * the method. */
                if (
                    this.current.id !== game.id ||
                    this.current.status !== GameStatus.Running
                )
                    throw new InvalidGameStateError(
                        "Game ended while the expansion was in flight",
                    );

                // See `allowShrink`.
                if (
                    !allowShrink &&
                    (width < canvas.width || height < canvas.height)
                )
                    throw new CanvasShrinkError();

                await canvas.flush();

                /* One axis can grow while the other is cut - a season that was
                 * rectangular before a mode took charge of the size does exactly
                 * that on its first move. Neither canvas method handles a mixed
                 * change, and neither should: `resize` refuses to lose artwork and
                 * `contract` refuses to invent it, which is what makes calling the
                 * wrong one an exception instead of a quiet loss.
                 *
                 * So it is done as the two operations it actually is - grow every
                 * axis that grows, then cut every axis that shrinks. Only one
                 * keyframe either way, since it is written after both and carries
                 * the canvas as it finally is. */
                const grown = canvas.resize(
                    Math.max(width, canvas.width),
                    Math.max(height, canvas.height),
                    anchor,
                );

                const cut =
                    width < canvas.width || height < canvas.height
                        ? canvas.contract(width, height, anchor)
                        : { offset: { x: 0, y: 0 }, destroyed: 0 };

                /* A cut can leave the publisher's queue naming a pixel the canvas
                 * no longer covers - `reframe()` drops it from `pixels`/`changes`,
                 * but the publisher is a separate object with a separate queue,
                 * and `flush()` reads a queued id's colour with no bounds check
                 * of its own. Still inside `exclusive()`, so nothing can queue a
                 * pixel against the old window after this and before the canvas
                 * catches up. */
                if (cut.destroyed) this.app.publisher?.prune();

                /* Everything after this runs whether or not the write lands - the
                 * heat map, the modes, and the game document below. The canvas is
                 * already resized and nothing undoes that, so a failed write that
                 * skipped them left all three describing the old window beside a
                 * canvas on the new one, until a restart reconciled it. The error
                 * still reaches the caller, once they have caught up. */
                let writeFailure: unknown = null;
                await canvas.recording!.writeResize().catch((err: unknown) => {
                    writeFailure = err ?? new Error("writeResize failed");
                });

                /* Both inside the lock, and both synchronous.
                 *
                 * These used to run out past the block, after an awaited
                 * `buildImage()` - a full PNG re-encode, hundreds of milliseconds.
                 * The mode sweep runs on its own 1s timer and takes this same lock,
                 * which was free for all of that, so a tick could land in between
                 * and read its own census against the *old* canvas while computing
                 * against the new width and height: `infection.budget()` divides a
                 * stale infected count by a fresh canvas area, `inflation.share()`
                 * likewise, and the grow-or-shrink decision for that tick comes out
                 * of numbers from two different canvases. Nothing corrupts - every
                 * write still goes through `Painter.paint()`'s own `contains()` - but
                 * the season plays by arithmetic that describes no canvas that ever
                 * existed. Held together with the resize, there is no such window.
                 *
                 * The heat map has to be drawn as a rectangle, so it holds a flat
                 * array and a resize moves every slot in it. Re-laid-out rather than
                 * reset, or an expansion would erase the record of exactly the area
                 * that got busy enough to need expanding around. */
                this.app.stats?.onCanvasResize(canvas);

                /* Not because anything a mode holds needs re-addressing - a
                 * coordinate survives a resize, which is the point of it - but
                 * because a cut destroys pixels, and a mode counting its own is now
                 * wrong. */
                this.app.modes?.expand();

                /* The row owes the new window from this turn on, and `current`
                 * follows the canvas now rather than after a database round
                 * trip. The write itself is after the lock (`writeWindow`).
                 *
                 * It used to be made here, under the lock, so that `end()` -
                 * which takes this same lock - could not seal the season
                 * between the resize and the row write and leave the Ended row
                 * at the old size. The debt does that job now: `end()` writes
                 * the window with the status whenever one is owed. And a slow
                 * database no longer holds the flushes and the mode sweeps
                 * behind this task.
                 *
                 * The corner comes off the canvas rather than being worked out
                 * here - resize() has just moved it by this expansion's anchor
                 * offset, and a season that was expanded before a restart
                 * carries earlier moves this call site never saw. */
                this.unsavedWindow = game.id;
                this.windowVersion++;

                const updated: MongoGame = {
                    ...this.current,
                    ...this.canvasWindow(canvas),
                };
                this.publishCurrent(updated, this.nextWriteSeq());

                return {
                    // Where the old top-left ended up, across both halves.
                    offset: {
                        x: grown.x + cut.offset.x,
                        y: grown.y + cut.offset.y,
                    },
                    destroyed: cut.destroyed,
                    writeFailure,
                    updated,
                };
            });

        /* The row write the resize owes. A failure leaves the debt for the
         * tick, as before, and still reaches the caller below once the rest
         * has caught up. */
        const saveFailure = await this.writeWindow(game.id).then(
            () => null,
            (err: unknown) => {
                this.app.log.error(
                    { err, game: game.id.toString() },
                    "game.resize_save_failed",
                );
                return err ?? new Error("game window save failed");
            },
        );

        await canvas.buildImage({ fresh: true });

        /* The row as written when the write landed - `writeWindow` published
         * it - and the canvas' own window over the old row when it did not. */
        const result = this.current.id === updated.id ? this.current : updated;

        this.app.log.info(
            {
                game: result.id.toString(),
                canvas: `${previous.width}x${previous.height} -> ${width}x${height}`,
                anchor,
                offset,
                /* Only a cut can lose anything, and when it does the number is
                 * the whole story of what just happened to somebody's art. */
                destroyed,
            },
            shrinking ? "game.canvas_cut" : "game.expanded",
        );

        this.broadcastState();
        await this.events.update(result);

        /* See where each was caught: the resize stands, and either the file
         * lacks its chunk or the row its window. After the Discord mirror,
         * which the tick does not retry for an edit - thrown before it, a
         * failed write skipped that too. */
        if (writeFailure ?? saveFailure) throw writeFailure ?? saveFailure;

        return result;
    }

    // -- admin operations ------------------------------------------------

    public async schedule(draft: GameDraft) {
        const game: MongoGame = {
            id: snowflake.generate(),
            name: draft.name ?? config.game.name,
            status: GameStatus.Scheduled,
            cooldown: draft.cooldown ?? config.game.cooldown,
            width: draft.width ?? config.game.width,
            height: draft.height ?? config.game.height,
            /* A season defines the origin as the corner it starts on, so this
             * is zero for almost all of them and an expansion anchored left or
             * up is what normally moves it. Settable because a season that
             * starts somewhere else is how the "corner is at zero" assumption
             * gets tested - see the note on the route's schema. */
            minX: draft.minX ?? 0,
            minY: draft.minY ?? 0,
            modes: draft.modes ?? [],
            startsAt: draft.startsAt,
            endsAt: draft.endsAt ?? null,
            startedAt: null,
            endedAt: null,
            tagsEnabled: draft.tagsEnabled ?? config.game.tagsEnabled,
            territoryRules: { ...config.territories },
            statsComputedAt: null,
            statsStartedAt: null,
            statsError: null,
            territoriesComputedAt: null,
            recording: null,
            discordEventId: null,
        };

        /* Before the insert, so the tick's `reconcileEvents` - which lists
         * games with no event yet - cannot see the row and create a second
         * event while this one's Discord round trip is in flight. Both writes
         * landed, the last one won, and the other event stayed on the guild
         * announcing nothing. */
        this.eventsInFlight.add(game.id);

        try {
            await this.app.repository.games.insertOne({
                ...game,
                modes: toJsonb(game.modes),
                territoryRules: toJsonb(game.territoryRules),
            });

            const discordEventId = await this.events.create(game);
            if (!discordEventId) return game;

            /* Not onto a game cancelled during the round trip - the race
             * `reconcileEvents` guards against too. That cancel found no
             * event id to delete, so the event would stay on the guild
             * announcing a game that is not going to happen. Running is kept:
             * a game due within seconds can be started by the tick meanwhile,
             * and its event is then the live one. */
            const seq = this.nextWriteSeq();
            const saved = await this.saveEventId(
                { ...game, discordEventId },
                () =>
                    this.app.repository.games.updateOne(
                        (eb) =>
                            eb.and([
                                eb("id", "=", game.id),
                                eb("status", "!=", GameStatus.Cancelled),
                            ]),
                        { discordEventId },
                    ),
            );

            // The game is scheduled either way; the tick retries the event.
            if (saved === undefined) return game;
            if (!saved) {
                await this.events.cancel({ ...game, discordEventId });
                return (
                    (await this.app.repository.games.findById(game.id)) ?? game
                );
            }

            this.publishCurrent(saved, seq);

            /* Started by the tick during the round trip: its own start found
             * no event id to move to ACTIVE, and Discord refuses SCHEDULED ->
             * COMPLETED, so left alone the event outlives the season. */
            if (saved.status === GameStatus.Running)
                await this.events.update(saved, EventStatus.Active);
            else await this.syncEditedEvent(game, saved);

            return saved;
        } finally {
            this.eventsInFlight.delete(game.id);
        }
    }

    /**
     * Applies an admin's edit.
     *
     * `requireStatus` makes the write conditional on the game still being in
     * that state, so a status the caller checked a moment ago cannot have
     * changed under it - the scheduler runs concurrently with every route.
     * Returns null when the game moved on; the caller decides what that means.
     */
    public async edit(
        game: MongoGame,
        changes: GameEdit,
        requireStatus?: GameStatus,
    ): Promise<MongoGame | null> {
        /* Being started right now - see `starting` - and, the other way round,
         * holding it off while this write is in flight - see `transitioning`.
         *
         * Every edit of a game read as Scheduled, not only a status-conditioned
         * one: `start()` rolls the recording from the row it claimed, so an
         * `endsAt` or `cooldown` landing after the claim went into the game
         * row but never into the header, which nothing can rewrite. */
        const guarded =
            requireStatus === GameStatus.Scheduled ||
            game.status === GameStatus.Scheduled;
        if (guarded && game.id === this.starting) return null;
        if (guarded) this.holdTransition(game.id);

        const seq = this.nextWriteSeq();
        let updated: MongoGame | null;
        try {
            updated = await this.app.repository.games.updateOne(
                requireStatus === undefined
                    ? { id: game.id }
                    : { id: game.id, status: requireStatus },
                serializeModesForUpdate(changes),
            );
        } finally {
            if (guarded) this.releaseTransition(game.id);
        }

        if (!updated) return null;

        this.publishCurrent(updated, seq);

        /* ModeService binds once per game id, so a Scheduled `current` - the
         * pre-scheduled first season - kept the modes it was bound with at
         * boot, and starting it (same id) never rebound: the season ran
         * without the modes `GET /game` showed. */
        if (changes.modes && updated.id === this.current.id)
            this.app.modes?.reload();

        /* Any edit to the game whose canvas is live changes what clients
         * display - not just a running one, since a finished season keeps
         * being served with its name and end time on screen. */
        if (updated.id === this.current.id) this.broadcastState();

        await this.events.update(updated);

        return updated;
    }

    /**
     * Cancels a scheduled game. Returns null if it is no longer Scheduled -
     * the tick may have started it since the caller looked.
     */
    /**
     * Stops one of the live season's modes without ending the season.
     *
     * The one exception to "modes are settled before a season starts": this is
     * an operational lever, not a design one - a mode misbehaving on a running
     * canvas needs an answer that is neither "wait for the season to end" nor
     * "turn every mode off at once".
     *
     * Only ever stops. Starting a mode mid-season would run its `onStart`
     * against a canvas that is already half painted, which is not what any of
     * them are written for.
     */
    public async disableMode(
        id: ModeId,
        behaviour: ModeStopBehaviour,
    ): Promise<{
        game: MongoGame;
        released: number;
        reverted: number;
    } | null> {
        return this.serializeModeChange(async () => {
            const game = this.current;

            // Between seasons `current` is the last Ended game, still on
            // screen - there is no live mode on it left to stop.
            if (game.status !== GameStatus.Running) return null;

            const entry = (game.modes ?? []).find((mode) => mode.id === id);

            if (!entry || entry.disabledAt) return null;

            /**
             * Undoing comes first, and before the document is even touched.
             *
             * Two reasons, and the second was learned the hard way. The pixels
             * have to still be the mode's own to be findable at all, which
             * `release` puts an end to. And if the undo cannot be done - an
             * expansion inside the window makes it meaningless - the whole
             * operation has to fail *here*, before anything changes: pressing
             * "revert" and quietly getting "release" is not a smaller version of
             * what was asked, it is a different, irreversible thing that also
             * forecloses ever reverting. Stopping is still one click away under
             * its own name.
             */
            /* Held off its tick from before the undo until it is stopped, so
             * nothing it paints meanwhile survives the revert as an ownerless
             * pixel - see `ModeService.pause`. */
            if (behaviour === "revert") this.app.modes?.pause(id);
            try {
                return await this.stopMode(game, id, behaviour);
            } finally {
                this.app.modes?.unpause(id);
            }
        });
    }

    private async stopMode(
        game: MongoGame,
        id: ModeId,
        behaviour: ModeStopBehaviour,
    ) {
        const reverted = behaviour === "revert" ? await this.revertMode(id) : 0;

        /* revertMode can run for seconds - long enough for the season to
         * have ended underneath it. Nothing else can have queued a mode
         * change in that window (this whole task is serialized against
         * enableMode/disableMode), but `modes` still has to be read fresh
         * here rather than off the `game` captured above, or this write
         * would blindly overwrite anything else that touched the game
         * document while the revert was running. */
        if (
            this.current.id !== game.id ||
            this.current.status !== GameStatus.Running
        )
            return null;

        const modes = (this.current.modes ?? []).map((mode) =>
            mode.id === id ? { ...mode, disabledAt: new Date() } : mode,
        );

        // Conditional for the same reason as in `enableMode`.
        const seq = this.nextWriteSeq();
        const updated = await this.app.repository.games.updateOne(
            { id: game.id, status: GameStatus.Running },
            serializeModesForUpdate({ modes }),
        );
        if (!updated) return null;
        // Awaited: `stop()` rebinds from `current` - see `publishCurrent`.
        await this.publishCurrent(updated, seq);

        const released =
            (await this.app.modes?.stop(
                id,
                behaviour === "freeze" ? "freeze" : "release",
            )) ?? 0;

        this.app.log.warn(
            {
                game: updated.id.toString(),
                mode: id,
                behaviour,
                released,
                reverted,
            },
            "game.mode_disabled",
        );

        return { game: updated, released, reverted };
    }

    /**
     * Puts back what a mode painted over, as far as the recording reaches.
     *
     * The only route to art a mode destroyed: it overwrote the author, and
     * what was there before is knowable only by replaying the file. Bounded by
     * `ROLLBACK_MAX_HOURS` like any other rollback - a mode that has been
     * running for days cannot be undone in full, and pretending otherwise
     * would mean replaying a season to answer one click.
     *
     * Throws rather than degrading: the caller asked to undo, and doing
     * something else instead is worse than doing nothing. A resize in the
     * window is no longer one of the reasons - a pixel names a coordinate and
     * a coordinate survives a resize - so what is left is a season with no
     * recording to read.
     */
    private async revertMode(id: ModeId): Promise<number> {
        const canvas = this.canvas;
        const author = systemAuthorFor(id);
        const filename = canvas?.recording?.filename ?? this.current.recording;

        if (!canvas || !author || !filename)
            throw new RollbackUnavailableError();

        const since =
            Date.now() - config.moderation.rollback.maxHours * 60 * 60 * 1000;

        /* Compacted, like the moderator rollback: an append-only revert left
         * the mode's placements in the log, so the heat map stayed lit where
         * they had been cleared and a restart's replay painted them back. */
        const outcome = await revertPixels(
            this.app,
            author,
            since,
            filename,
            true,
            { compact: true },
        );

        return outcome.pixels;
    }

    /**
     * Switches a mode on for the season that is running, adding it if it was
     * never declared and restarting it if it was stopped.
     *
     * Deliberately allowed, where it once was not. The rule used to be "modes
     * are settled before a season starts", on the grounds that `onStart`
     * assumes a blank canvas - but a mode joining mid-season does not go
     * through `onStart` at all, it goes through `onRecover`, which is the same
     * path a restart takes and which every mode already has to handle.
     *
     * What it costs is a gameplay question rather than a technical one: the
     * rules change under the people playing, so this broadcasts and is logged
     * loudly.
     */
    public async enableMode(
        id: ModeId,
        config: Record<string, unknown> | undefined,
        resolve: (
            requested: { id: string; config?: Record<string, unknown> }[],
        ) => GameModeConfig[],
        /**
         * How long to run it for, or absent to run it until it is stopped by
         * hand. See `GameModeConfig.trialUntil`.
         *
         * Absent clears any trial the mode was already under, so switching a
         * mode on plainly is always the way to say "and leave it on".
         */
        trialMs?: number,
        /** Accepts what `checkJoinSize` says enabling it would do. */
        allowResize = false,
    ): Promise<MongoGame | null> {
        // Serialized against disableMode: that one awaits a possibly
        // multi-second revert between reading `current.modes` and writing it
        // back, and this must not read-modify-write the same field in between.
        return this.serializeModeChange(async () => {
            const game = this.current;
            if (game.status !== GameStatus.Running) return null;

            const existing = (game.modes ?? []).find((mode) => mode.id === id);

            /* Validated through the same path a scheduled season takes, including
             * the checks on which modes may share one - a mode added by hand must
             * not be able to reach a combination the schedule would have refused. */
            const others = (game.modes ?? []).filter(
                (mode) => mode.id !== id && !mode.disabledAt,
            );
            const [resolved] = resolve([
                ...others.map((mode) => ({ id: mode.id, config: mode.config })),
                { id, config: config ?? existing?.config },
            ]).filter((mode) => mode.id === id);

            if (!resolved) return null;

            /* The schedule's size rule, in the form it takes on a live canvas -
             * see `checkJoinSize`. Refused unless asked for in so many words:
             * it is the one way a single request destroys a season's art. */
            if (!allowResize && this.canvas) {
                const mismatch = checkJoinSize(
                    resolved,
                    this.canvas.width,
                    this.canvas.height,
                );
                if (mismatch) throw new ModeResizeRequiredError(id, mismatch);
            }

            const entry: GameModeConfig = {
                ...resolved,
                disabledAt: null,
                // Kept if it has been running since the start; stamped otherwise.
                enabledAt: existing?.enabledAt ?? new Date(),
                trialUntil: trialMs ? new Date(Date.now() + trialMs) : null,
            };

            const modes = existing
                ? (game.modes ?? []).map((mode) =>
                      mode.id === id ? entry : mode,
                  )
                : [...(game.modes ?? []), entry];

            /* Conditional on the season still running: `end()` does not go
             * through `modesQueue`, so it can seal the season while this task
             * is in flight, and an unconditional write put an enabled mode on
             * an Ended row and answered 200. */
            const seq = this.nextWriteSeq();
            const updated = await this.app.repository.games.updateOne(
                { id: game.id, status: GameStatus.Running },
                serializeModesForUpdate({ modes }),
            );
            if (!updated) return null;
            // Awaited: `resume()` rebinds from `current` - see `publishCurrent`.
            await this.publishCurrent(updated, seq);

            this.app.modes?.resume(id);

            this.app.log.warn(
                {
                    game: updated.id.toString(),
                    mode: id,
                    added: !existing,
                    trialUntil:
                        timestamp(entry.trialUntil)?.toISOString() ?? null,
                },
                "game.mode_enabled",
            );

            this.broadcastState();

            return updated;
        });
    }

    public async cancel(game: MongoGame): Promise<MongoGame | null> {
        /* Database first, Discord second: the class contract is that the
         * database is the source of truth and Discord is a mirror. The old
         * order could delete the event and then fail the write, leaving a
         * live game pointing at an event that no longer exists. */

        /* Being started right now - see `starting` - and, the other way round,
         * holding it off while this write is in flight - see `transitioning`. */
        if (game.id === this.starting) return null;
        this.holdTransition(game.id);

        const seq = this.nextWriteSeq();
        let updated: MongoGame | null;
        try {
            updated = await this.app.repository.games.updateOne(
                { id: game.id, status: GameStatus.Scheduled },
                { status: GameStatus.Cancelled },
            );
        } finally {
            this.releaseTransition(game.id);
        }

        if (!updated) return null;

        this.publishCurrent(updated, seq);

        // Deleted outright, so the id it held is stale - drop it.
        if (await this.events.cancel(updated)) {
            const clearSeq = this.nextWriteSeq();
            const cleared = await this.save(updated.id, {
                discordEventId: null,
            });

            this.publishCurrent(cleared, clearSeq);

            return cleared;
        }

        return updated;
    }

    // -- state -----------------------------------------------------------

    /** The GameState payload broadcast on every lifecycle change. */
    public state() {
        return {
            name: this.current.name,
            cooldown: this.current.cooldown,
            // Superseded by `status`, kept for clients that predate it. Means
            // "not placeable" - see the note in routes/serialize.ts.
            ended: this.current.status !== GameStatus.Running,
            status: STATUS_TO_PROTO[this.current.status],
            startsAt: this.current.startsAt.getTime(),
            endsAt: this.current.endsAt?.getTime(),
            canvas: {
                width: this.current.width,
                height: this.current.height,
                /* From the document, not the live canvas, for the same reason
                 * width and height are: this describes `current`, which
                 * between seasons is a game the canvas is no longer playing.
                 * attach() is what keeps the two agreeing. */
                minX: this.current.minX ?? 0,
                minY: this.current.minY ?? 0,
            },
            /* From the service, not the document: the document says which modes
             * the season is played under, and this says what they are doing -
             * a list a client can compare against its own to see one switched
             * on or stopped. Optional because the modes plugin is registered
             * after this one, so `state()` can be reached before it exists. */
            modes: this.app.modes?.states() ?? [],
            /* What a client otherwise only learns from `GET /game` at page
             * load. A tab left open across a season change kept the old
             * season's id, time range and tags setting until it reloaded -
             * the timeline scrubbed the last season's range against the new
             * recording, and a season started without tags kept the panel. */
            id: Long.fromBigInt(this.current.id, true),
            startedAt: this.current.startedAt?.getTime(),
            endedAt: this.current.endedAt?.getTime(),
            tagsEnabled: this.current.tagsEnabled !== false,
        };
    }

    /**
     * Sends the state to everybody.
     *
     * Public because `ModeService` calls it too: a mode's own state rides on
     * this payload, and the alternative was a second shape on the wire for
     * clients to tell apart from a full one.
     */
    public broadcastState() {
        try {
            broadcast(
                Envelope.encode({
                    id: 0,
                    timestamp: Date.now(),
                    server: { state: this.state() },
                }).finish(),
            );
        } catch (err) {
            this.app.log.error({ err }, "game.state_broadcast_failed");
        }
    }

    // -- persistence -----------------------------------------------------

    /* Monotonic, allocated before a write is issued and compared when its
     * result is published - the same discipline `base.cache.ts` applies to a
     * cached row, and for the same reason. See `publishCurrent`. */
    private writeSeq = 0;
    private publishedSeq = 0;

    /* The running game whose row still holds the window from before a
     * resize, because the write after it failed. See `saveUnsavedWindow`. */
    private unsavedWindow: bigint | null = null;

    /* A game left Running in the database by a start whose unwind could not
     * write it back. See `unstrandStart`. */
    private strandedStart: bigint | null = null;

    /* Bumped by every resize, so a window write can tell whether the canvas
     * moved again while it was in flight - see `writeWindow`. */
    private windowVersion = 0;

    /* How many rows have been published, and what that count was when each
     * ticket was issued - a ticket whose count has moved by the time it
     * publishes was in flight alongside another publisher. Entries are
     * dropped on publish; a write that threw never publishes, so the map is
     * capped rather than trusted to drain. */
    private publishCount = 0;
    private ticketsAt = new Map<number, number>();

    private nextWriteSeq() {
        const seq = ++this.writeSeq;

        this.ticketsAt.set(seq, this.publishCount);
        if (this.ticketsAt.size > 64)
            this.ticketsAt.delete(this.ticketsAt.keys().next().value!);

        return seq;
    }

    /**
     * Publishes a freshly-written document as `current`, unless something newer
     * already is.
     *
     * `current` is read by `app.game`, by `state()`/`broadcastState()` and by
     * every placement, and it was assigned from eight places, each with its own
     * `RETURNING` snapshot and no ordering between them. Two independent writers
     * to one row - an admin's `PATCH /game/current` and the tick's
     * `reconcileEvents()`, say - both get a correct row from Postgres, which
     * merges their column sets whichever way round they commit; but nothing
     * makes the *JS* resolution order match the commit order, so the one that
     * resolved last could publish a snapshot taken before the other's write
     * landed. The database stayed right and the server went on telling every
     * client something it had already superseded, until the next write to that
     * field.
     *
     * `seq` is the ticket taken before the write was issued, so "newer" means
     * "issued later", which is the only order this can know. A write whose
     * result is refused here is not lost - the row holds it, and the next read
     * or write of `current` carries it.
     *
     * Resolves once `current` carries this write, re-read included. Most
     * callers need not wait; one that acts on `current` straight after - a
     * mode switch rebinding `ModeService` from it - must, or it acts on the
     * row the refused write was meant to replace.
     */
    private publishCurrent(updated: MongoGame, seq: number): Promise<void> {
        if (updated.id !== this.current.id) return Promise.resolve();

        /* Refused, but not dropped: issue order is not commit order, so the
         * refused row may be the one that committed last and carry a change
         * the published one lacks - a `disableMode` racing a `writeWindow`
         * left `current.modes` without its `disabledAt`, and the next rebind
         * started the mode again. Both writes have answered by now, so a read
         * issued from here sees both. */
        const overlapped = this.ticketsAt.get(seq) !== this.publishCount;
        this.ticketsAt.delete(seq);

        if (seq <= this.publishedSeq) return this.republishCurrent(updated.id);

        this.publishedSeq = seq;
        this.publishCount++;
        this.current = this.withUnsavedWindow(updated);

        /* Accepted, but not trusted: the later-issued write can be the one
         * that committed first, so its row lacks the earlier write's change
         * and, arriving last, overwrote a row that had both. Another row was
         * published while this write was in flight, so read the row back. */
        if (overlapped) return this.republishCurrent(updated.id);

        return Promise.resolve();
    }

    /** Re-reads the current row and publishes it - see `publishCurrent`. */
    private async republishCurrent(id: bigint) {
        const seq = this.nextWriteSeq();

        try {
            const row = await this.app.repository.games.findById(id);
            this.ticketsAt.delete(seq);

            if (row && seq > this.publishedSeq && row.id === this.current.id) {
                const before = JSON.stringify(this.current.modes ?? []);

                this.publishedSeq = seq;
                this.publishCount++;
                this.current = this.withUnsavedWindow(row);

                /* `ModeService` rebinds only when told to or when the season
                 * changes, so a re-read that brings a mode switch back - the
                 * one a refused publish lost - has to tell it, or a disabled
                 * mode stays bound and keeps painting. */
                if (JSON.stringify(this.current.modes ?? []) !== before)
                    this.app.modes?.reload();
            }
        } catch (err) {
            this.app.log.warn(
                { err, game: id.toString() },
                "game.current_reread_failed",
            );
        }
    }

    /**
     * The row with the canvas' window laid over it while a resize still owes
     * the row that window (`unsavedWindow`). Any other write to the row in
     * that time - an edit, a mode switch - returns the old window, and
     * publishing it as is told every client the canvas was its old size until
     * the tick's retry, which does not broadcast.
     */
    private withUnsavedWindow(row: MongoGame): MongoGame {
        if (this.unsavedWindow !== row.id || !this.canvas) return row;

        return { ...row, ...this.canvasWindow(this.canvas) };
    }

    /**
     * Makes `document` the live game outright, superseding anything in flight.
     *
     * For the transitions that are not an edit to the current game but a change
     * of *which* game is current - a season starting, ending, or a failed start
     * being unwound. Those decide what `current` is rather than refreshing it, so
     * they take the newest ticket by definition; an `edit()` still resolving
     * from before must not be allowed to put the previous season back.
     */
    private claimCurrent(document: MongoGame) {
        this.publishedSeq = this.nextWriteSeq();
        /* Through the window debt like every other assignment. A start ends
         * by claiming the row its `recording` save returned, and an expansion
         * landing while that save was out has already moved the canvas - the
         * row is from before it, so taken as-is it put the old size back on
         * `current` and broadcast it to every client. */
        this.current = this.withUnsavedWindow(document);
    }

    private async save(id: bigint, changes: Partial<MongoGame>) {
        const updated = await this.app.repository.games.updateOne(
            { id },
            serializeModesForUpdate(changes),
        );

        if (!updated) throw new Error(`game ${id} vanished while updating`);

        return updated;
    }

    private requireCanvas() {
        if (!this.canvas)
            throw new Error("GameService used before attach(canvas)");

        return this.canvas;
    }

    /**
     * Picks the game whose canvas should be in memory: the live one, else the
     * most recent finished one, else the next announced one, else a bootstrap
     * game for a genuinely empty database.
     */
    private async resolveCurrent(): Promise<MongoGame> {
        const running = await this.app.repository.games.findRunning();
        if (running) return running;

        const ended = await this.app.repository.games.findLastEnded();
        if (ended) return ended;

        /* An admin who pre-scheduled the first season before anything ever ran
         * still needs `current` to point somewhere. Adopting the upcoming game
         * keeps GET /game truthful ("starts at X") and, because it is not
         * Running, placement stays rejected until the tick actually starts it.
         * Bootstrapping instead would invent a season the tick then kills. */
        const [upcoming] = await this.app.repository.games.findUpcoming(1);
        if (upcoming) return upcoming;

        const now = new Date();
        const game: MongoGame = {
            id: snowflake.generate(),
            name: config.game.name,
            status: GameStatus.Running,
            cooldown: config.game.cooldown,
            width: config.game.width,
            height: config.game.height,
            minX: 0,
            minY: 0,
            startsAt: now,
            endsAt: null,
            startedAt: now,
            endedAt: null,
            territoryRules: { ...config.territories },
            tagsEnabled: config.game.tagsEnabled,
            /* A bootstrapped season runs plain. Modes are a per-season choice
             * an admin makes, and there is nobody to have made it here. */
            modes: [],
            statsComputedAt: null,
            statsStartedAt: null,
            statsError: null,
            territoriesComputedAt: null,
            recording: null,
            discordEventId: null,
        };

        await this.app.repository.games.insertOne({
            ...game,
            modes: toJsonb(game.modes),
            territoryRules: toJsonb(game.territoryRules),
        });

        this.app.log.info({ game: game.id.toString() }, "game.bootstrapped");

        return game;
    }
}
