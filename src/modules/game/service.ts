import type { FastifyInstance } from "fastify";
import { maxBy } from "es-toolkit";
import { config } from "@core/config";
import { LagMonitor, snowflake } from "@utils";
import { broadcast } from "@core/websocket";
import { Envelope, GameStatus as ProtoGameStatus } from "@proto";
import {
    revertPixels,
    type CanvasAnchor,
    type CanvasService,
} from "@modules/canvas";
import { systemAuthorFor, type ModeStopBehaviour } from "@modules/modes";
import { resetHistorySessions } from "@modules/canvas/routes/get-history.route";
import { GameStatus, type GameModeConfig, type MongoGame } from "./entity";
import type { ModeId } from "@shared";
import { EventStatus, GameEvents } from "./discord";
import { InvalidGameStateError } from "./errors";
import { RollbackUnavailableError } from "@modules/canvas/errors";

/** Fields an admin may supply when scheduling a game. */
export interface GameDraft {
    name?: string;
    cooldown?: number;
    width?: number;
    height?: number;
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

    /* A tick that outlasts its interval costs the next one, and with it the
     * resolution of every start, end and trial expiry - see LagMonitor. */
    private readonly lag = new LagMonitor(config.game.tickMs);

    /* Failed Discord creates per game, so a permanently-rejected one stops
     * being retried. Cleared on success; bounded by the schedule's size. */
    private readonly eventAttempts = new Map<bigint, number>();
    private static readonly maxEventAttempts = 5;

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

        await service.migrate();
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
         * rolls a fresh one - so it is the name to adopt. */
        const rolling = canvas.recording?.filename ?? null;

        if (
            this.current.status === GameStatus.Running &&
            !this.current.recording &&
            rolling
        ) {
            this.app.log.warn(
                { game: this.current._id.toString(), recording: rolling },
                "game.recording_adopted",
            );

            this.current = await this.save(this.current._id, {
                recording: rolling,
            });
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
                { game: this.current._id.toString(), stored, recovered },
                "game.canvas_size_followed",
            );

            this.current = await this.save(this.current._id, {
                width: canvas.width,
                height: canvas.height,
            });
        }

        /* The origin follows the canvas for the same reason the size above now
         * does, and it always did: the origin describes the layout of the
         * buffer that is actually in memory, and
         * every canonical coordinate handed to a client is converted against
         * it. Keeping a larger stored value over a canvas that came back
         * without that expansion (or that was just regrown top-left above,
         * which puts the art somewhere the original anchor did not) would put
         * every shared link and every stencil out by the difference - worse
         * than admitting the canonical space moved. The database is the mirror
         * here; it only has its own copy so GET /game can answer for a season
         * that is no longer loaded. */
        if (
            canvas.originX !== this.current.originX ||
            canvas.originY !== this.current.originY
        ) {
            this.app.log.warn(
                {
                    game: this.current._id.toString(),
                    stored: `${this.current.originX},${this.current.originY}`,
                    recovered: `${canvas.originX},${canvas.originY}`,
                },
                "game.canvas_origin_reconciled",
            );

            this.current = await this.save(this.current._id, {
                originX: canvas.originX,
                originY: canvas.originY,
            });
        }

        this.interval = setInterval(() => this.tick(), config.game.tickMs);
    }

    destroy() {
        clearInterval(this.interval);
    }

    // -- scheduling ------------------------------------------------------

    private async tick() {
        if (this.ticking) return this.lag.skip();
        this.ticking = true;

        const startedAt = Date.now();

        try {
            const now = new Date();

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
        } catch (err) {
            this.app.log.error({ err }, "game.tick_failed");
        } finally {
            this.ticking = false;

            const behind = this.lag.done(startedAt, Date.now());
            if (behind) this.app.log.warn(behind, "game.tick_behind");
        }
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
            const due = (this.current.modes ?? []).find((mode) => {
                const until = timestamp(mode.trialUntil);

                return !mode.disabledAt && until !== null && until <= now;
            });

            if (!due) return;

            this.app.log.warn(
                {
                    game: this.current._id.toString(),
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

            const attempts = this.eventAttempts.get(game._id) ?? 0;
            if (attempts >= GameService.maxEventAttempts) continue;

            const discordEventId = await this.events.create(game);

            if (!discordEventId) {
                this.eventAttempts.set(game._id, attempts + 1);
                continue;
            }

            this.eventAttempts.delete(game._id);

            const saved = await this.save(game._id, { discordEventId });
            if (saved._id === this.current._id) this.current = saved;
        }
    }

    // -- transitions -----------------------------------------------------

    /** Starts a game: blank canvas at its size, fresh recording, announce. */
    public async start(game: MongoGame) {
        const canvas = this.requireCanvas();

        // Only one game is live at a time; wind down whatever is running.
        if (
            this.current.status === GameStatus.Running &&
            this.current._id !== game._id
        ) {
            await this.end(this.current);
        }

        const startedAt = new Date();

        /* Claim the game with the status as part of the filter, not from a
         * prior read: that is what makes "exactly one start" hold against a
         * concurrent tick or an admin route racing us. */
        const started = await this.app.repository.games.updateOne(
            { _id: game._id, status: GameStatus.Scheduled },
            { $set: { status: GameStatus.Running, startedAt } },
        );

        if (!started) {
            this.app.log.warn(
                { game: game._id.toString() },
                "game.start_lost_race",
            );

            return;
        }

        /* Point `current` at the new game before the canvas work, so nothing
         * in that window reads the previous season as live - and remember the
         * old one, because a failure has to put everything back. */
        const previous = this.current;
        this.current = started;

        let filename: string;

        try {
            filename = await canvas.exclusive(async () => {
                /* Ids queued against the season that just ended, on a canvas
                 * that is about to be blanked and possibly resized. Sending
                 * them would paint last season's pixels onto the new one. */
                this.app.publisher?.clear();

                canvas.reset(started.width, started.height);

                return canvas.recording!.roll({
                    gameId: started._id,
                    name: started.name,
                    cooldown: started.cooldown,
                    startedAt,
                    endsAt: started.endsAt,
                });
            });

            await canvas.buildImage();
        } catch (err) {
            /* Without this the game is stranded: no longer Scheduled so
             * findDue() skips it, and never `current` so the end-check skips
             * it too - only a restart would recover. Put it back and let the
             * next tick retry. */
            this.app.log.error(
                { err, game: game._id.toString() },
                "game.start_failed",
            );

            this.current = previous;

            await this.save(game._id, {
                status: GameStatus.Scheduled,
                startedAt: null,
            }).catch((rollbackErr) =>
                this.app.log.error(
                    { err: rollbackErr, game: game._id.toString() },
                    "game.start_rollback_failed",
                ),
            );

            throw err;
        }

        this.current = await this.save(game._id, { recording: filename });

        this.app.log.info(
            {
                game: this.current._id.toString(),
                name: this.current.name,
                canvas: `${this.current.width}x${this.current.height}`,
                recording: filename,
            },
            "game.started",
        );

        /* A blank canvas is exactly what a mode's onStart is written for, and
         * it has to run before anything can be placed on it. */
        this.app.modes?.start();

        /* A fresh season starts everyone's live totals at zero - the canvas
         * has just been blanked, so carrying the old counts over would credit
         * placements that are no longer on it. */
        this.app.stats?.onSeasonStart(this.current);

        /* Time-travel cursors point at the previous season's recording, and
         * their cached frames are of a canvas that no longer exists. */
        resetHistorySessions();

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
            await canvas.flush();

            /* Sealed, not merely closed: this is the one place that knows the
             * season is over rather than that the process is going away. The
             * footer it writes is what lets a later reader tell a finished
             * recording from one whose writer was killed - and what stops the
             * next boot from appending a new season's deltas to it. Flushed
             * first, so the checksum it stamps covers what is on disk. */
            await canvas.recording?.finalize();
        });

        this.app.modes?.end();

        this.current = await this.save(game._id, {
            status: GameStatus.Ended,
            endedAt: new Date(),
        });

        this.app.log.info(
            { game: game._id.toString(), name: game.name },
            "game.ended",
        );

        this.broadcastState();
        await this.events.update(this.current, EventStatus.Completed);
    }

    /**
     * Grows the live canvas, keeping existing art at `anchor`.
     *
     * Order matters and is enforced under one lock: flush the pending deltas
     * while they still mean the old width, remap, then record the resize
     * keyframe that molten reads as "new segment, this is the whole canvas".
     */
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

        return this.resizeCanvas(width, height, anchor);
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
    ) {
        const canvas = this.requireCanvas();

        /* Captured before the awaits: a tick starting the next season in the
         * middle of this would otherwise send the new size to whichever game
         * `current` had become. */
        const game = this.current;

        /* Captured before the resize: a mode holding pixel ids needs to know
         * what width they were numbered against, and the canvas is about to
         * stop being able to say. */
        const previous = { width: canvas.width, height: canvas.height };

        const shrinking = width < previous.width || height < previous.height;

        const { offset, destroyed } = await canvas.exclusive(async () => {
            await canvas.flush();

            /* Same re-addressing as the heat map and the modes below, but this
             * one has to happen *inside* the lock: the publisher is holding
             * pixel ids numbered against the old width, and a flush landing
             * after the resize would send them as though they meant the new
             * one. They are dropped rather than sent early because the resize
             * broadcasts the canvas anew anyway. */
            this.app.publisher?.clear();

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

            await canvas.recording!.writeResize();

            return {
                // Where the old top-left ended up, across both halves.
                offset: {
                    x: grown.x + cut.offset.x,
                    y: grown.y + cut.offset.y,
                },
                destroyed: cut.destroyed,
            };
        });

        await canvas.buildImage();

        /* The heat map is addressed by pixel id, and an id is `y * width + x` -
         * changing the width re-addresses every one of them. Remapped rather
         * than reset, or an expansion would erase the record of exactly the
         * area that got busy enough to need expanding around. */
        this.app.stats?.onCanvasResize(width, height, offset);

        /* Same reason as the heat map above: a mode holding pixel ids is
         * holding `y * width + x` against a width that just changed. */
        this.app.modes?.expand({ ...previous, offset });

        /* The origin comes off the canvas rather than being added up here -
         * resize() has just accumulated this expansion's anchor offset into
         * it, and a season that was expanded before a restart carries earlier
         * ones that this call site never saw. */
        const updated = await this.save(game._id, {
            width,
            height,
            originX: canvas.originX,
            originY: canvas.originY,
        });
        if (this.current._id === updated._id) this.current = updated;

        this.app.log.info(
            {
                game: updated._id.toString(),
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
        await this.events.update(updated);

        return updated;
    }

    // -- admin operations ------------------------------------------------

    public async schedule(draft: GameDraft) {
        const game: MongoGame = {
            _id: snowflake.generate(),
            name: draft.name ?? config.game.name,
            status: GameStatus.Scheduled,
            cooldown: draft.cooldown ?? config.game.cooldown,
            width: draft.width ?? config.game.width,
            height: draft.height ?? config.game.height,
            // A season starts as its own canonical space; only an expansion
            // moves this.
            originX: 0,
            originY: 0,
            modes: draft.modes ?? [],
            startsAt: draft.startsAt,
            endsAt: draft.endsAt ?? null,
            startedAt: null,
            endedAt: null,
            tagsEnabled: draft.tagsEnabled ?? config.game.tagsEnabled,
            statsComputedAt: null,
            statsStartedAt: null,
            statsError: null,
            recording: null,
            discordEventId: null,
        };

        await this.app.repository.games.insertOne(game);

        const discordEventId = await this.events.create(game);
        if (!discordEventId) return game;

        return this.save(game._id, { discordEventId });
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
        const updated = await this.app.repository.games.updateOne(
            requireStatus === undefined
                ? { _id: game._id }
                : { _id: game._id, status: requireStatus },
            { $set: changes },
        );

        if (!updated) return null;

        if (updated._id === this.current._id) this.current = updated;

        /* Any edit to the game whose canvas is live changes what clients
         * display - not just a running one, since a finished season keeps
         * being served with its name and end time on screen. */
        if (updated._id === this.current._id) this.broadcastState();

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
        const game = this.current;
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
        const reverted = behaviour === "revert" ? await this.revertMode(id) : 0;

        const modes = (game.modes ?? []).map((mode) =>
            mode.id === id ? { ...mode, disabledAt: new Date() } : mode,
        );

        const updated = await this.save(game._id, { modes });
        if (this.current._id === updated._id) this.current = updated;

        const released =
            (await this.app.modes?.stop(
                id,
                behaviour === "freeze" ? "freeze" : "release",
            )) ?? 0;

        this.app.log.warn(
            {
                game: updated._id.toString(),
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
     * window is no longer one of the reasons - `planRollback` follows art
     * through those by canonical coordinate - so what is left is a season with
     * no recording to read.
     */
    private async revertMode(id: ModeId): Promise<number> {
        const canvas = this.canvas;
        const author = systemAuthorFor(id);
        const filename = canvas?.recording?.filename ?? this.current.recording;

        if (!canvas || !author || !filename)
            throw new RollbackUnavailableError();

        const since =
            Date.now() - config.moderation.rollback.maxHours * 60 * 60 * 1000;

        const outcome = await revertPixels(
            this.app,
            author,
            since,
            filename,
            true,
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
    ): Promise<MongoGame | null> {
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

        const entry: GameModeConfig = {
            ...resolved,
            disabledAt: null,
            // Kept if it has been running since the start; stamped otherwise.
            enabledAt: existing?.enabledAt ?? new Date(),
            trialUntil: trialMs ? new Date(Date.now() + trialMs) : null,
        };

        const modes = existing
            ? (game.modes ?? []).map((mode) => (mode.id === id ? entry : mode))
            : [...(game.modes ?? []), entry];

        const updated = await this.save(game._id, { modes });
        if (this.current._id === updated._id) this.current = updated;

        this.app.modes?.resume(id);

        this.app.log.warn(
            {
                game: updated._id.toString(),
                mode: id,
                added: !existing,
                trialUntil: timestamp(entry.trialUntil)?.toISOString() ?? null,
            },
            "game.mode_enabled",
        );

        this.broadcastState();

        return updated;
    }

    public async cancel(game: MongoGame): Promise<MongoGame | null> {
        /* Database first, Discord second: the class contract is that the
         * database is the source of truth and Discord is a mirror. The old
         * order could delete the event and then fail the write, leaving a
         * live game pointing at an event that no longer exists. */
        const updated = await this.app.repository.games.updateOne(
            { _id: game._id, status: GameStatus.Scheduled },
            { $set: { status: GameStatus.Cancelled } },
        );

        if (!updated) return null;

        if (updated._id === this.current._id) this.current = updated;

        // Deleted outright, so the id it held is stale - drop it.
        if (await this.events.cancel(updated)) {
            const cleared = await this.save(updated._id, {
                discordEventId: null,
            });

            if (cleared._id === this.current._id) this.current = cleared;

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
                originX: this.current.originX ?? 0,
                originY: this.current.originY ?? 0,
            },
            /* From the service, not the document: the document says which modes
             * the season is played under, and this says what they are doing -
             * a list a client can compare against its own to see one switched
             * on or stopped. Optional because the modes plugin is registered
             * after this one, so `state()` can be reached before it exists. */
            modes: this.app.modes?.states() ?? [],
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

    private async save(_id: bigint, changes: Partial<MongoGame>) {
        const updated = await this.app.repository.games.updateOne(
            { _id },
            { $set: changes },
        );

        if (!updated) throw new Error(`game ${_id} vanished while updating`);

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
            _id: snowflake.generate(),
            name: config.game.name,
            status: GameStatus.Running,
            cooldown: config.game.cooldown,
            width: config.game.width,
            height: config.game.height,
            originX: 0,
            originY: 0,
            startsAt: now,
            endsAt: null,
            startedAt: now,
            endedAt: null,
            tagsEnabled: config.game.tagsEnabled,
            /* A bootstrapped season runs plain. Modes are a per-season choice
             * an admin makes, and there is nobody to have made it here. */
            modes: [],
            statsComputedAt: null,
            statsStartedAt: null,
            statsError: null,
            recording: null,
            discordEventId: null,
        };

        await this.app.repository.games.insertOne(game);

        this.app.log.info({ game: game._id.toString() }, "game.bootstrapped");

        return game;
    }

    /**
     * Brings pre-scheduling documents up to the current shape.
     *
     * The old boot code upserted with $setOnInsert, so an existing document
     * would never gain the new fields on its own.
     */
    private async migrate() {
        /* Documents from before the lifecycle work are handled below, but
         * anything migrated *then* never sees a field added later - so settings
         * introduced since get their own catch-up pass. */
        const backfilled = await this.app.repository.games.backfillSettings();

        if (backfilled) {
            this.app.log.info(
                { games: backfilled },
                "game.settings_backfilled",
            );
        }

        const legacy =
            (await this.app.repository.games.findUnmigrated()) as (MongoGame & {
                ended?: boolean;
            })[];

        if (!legacy.length) return;

        /* At most one game may be Running, but the legacy schema had no such
         * constraint - several documents can carry `ended: false`. Only the
         * newest of them takes over as the live season; the rest are recorded
         * as finished. */
        const running = maxBy(
            legacy.filter((game) => !game.ended),
            (game) => game.startsAt?.getTime() ?? 0,
        );

        for (const game of legacy) {
            const startsAt = game.startsAt ?? new Date();
            const isRunning = running !== undefined && game._id === running._id;

            await this.app.repository.games.updateOne({ _id: game._id }, {
                $set: {
                    status: isRunning ? GameStatus.Running : GameStatus.Ended,
                    startsAt,
                    endsAt: null,
                    startedAt: startsAt,
                    /* Deliberately null rather than "now": we do not know when
                     * these ended, and stamping the boot time would make an
                     * ancient season out-rank a real one in findLastEnded. */
                    endedAt: null,
                    // Tags per season did not exist yet; these all ran with
                    // attribution on, so that is what they are recorded as.
                    tagsEnabled: true,
                    // Modes came later still; none of these ran any.
                    modes: [],
                    /* Their recordings are long gone, so there is nothing to
                     * aggregate - mark them done rather than have the job
                     * retry a missing file for every one, forever. */
                    statsComputedAt: new Date(),
                    statsStartedAt: null,
                    statsError: "no_recording",
                    recording: null,
                    discordEventId: null,
                },
                $unset: { ended: "" },
            } as object);

            this.app.log.info(
                { game: game._id.toString(), running: isRunning },
                "game.migrated",
            );
        }
    }
}
