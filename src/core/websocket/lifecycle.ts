import { WebSocketError } from "@core/errors";
import { config } from "@core/config";
import { Envelope, ErrorCode } from "@proto";
import { SocketCloseCode } from "@protocol";
import { metrics, pow, SerialQueue, TemporaryId } from "@utils";
import { EscalatingLockout } from "@utils/cooldown";
import type { FastifyBaseLogger } from "fastify";
import { webhook } from "@utils";
import {
    SOCKET_OPEN,
    type AppSocket,
    type SocketConnection,
    type WebSocketOperationsMap,
} from "./types";
import { clients } from "./clients";
import type { LockoutStore } from "./ip-lockout-store";

/**
 * A connection's whole life, with no socket library anywhere in it.
 *
 * Everything here takes an `AppSocket` (send/close/readyState) and a
 * `SocketState`, so the same handshake, the same rate limiting and the same
 * dispatch run whether the socket came from `@fastify/websocket` or from
 * `Bun.serve`. The transport's job is reduced to wiring events to these four
 * functions and holding the state somewhere - a closure on one, `ws.data` on
 * the other.
 */

const isValidPacket = (length: number) => length >= 8 && length <= 256;

/** The window every per-second `SlidingRate` in this file is measured over. */
const RATE_WINDOW_MS = 1000;

/**
 * How many dispatched operations one connection may have outstanding.
 *
 * Generous against `maxMessagesPerSecond` (20 by default): reaching it means the
 * handler is more than a second behind the client, which is a stalled backend
 * rather than a busy one. A client that is merely fast never sees it, because its
 * own rate limit bites first.
 */
const MAX_PENDING_OPERATIONS = 32;

/**
 * An O(1)-per-hit estimate of the rate over the trailing `windowMs`, without
 * a fixed reset boundary a client can straddle.
 *
 * A naive "reset the count every 1000ms" counter lets a client send the full
 * allowance at t=999ms and again at t=1001ms - two windows' worth of traffic
 * in 2ms. This is the standard fixed-bucket sliding-window approximation
 * instead: the current bucket's count plus the previous bucket's, weighted by
 * how much of it still overlaps the trailing window. No array of timestamps -
 * this runs on every WebSocket message, so the per-hit cost has to stay O(1).
 */
class SlidingRate {
    private bucket = -1;
    private count = 0;
    private previousCount = 0;
    /** The latest `now` this instance has ever seen - see `hit`'s clamp. */
    private lastNow = -Infinity;

    constructor(private readonly windowMs: number) {}

    /** Records one hit and returns the estimated rate over the trailing window. */
    hit(rawNow = Date.now()): number {
        /* Clamped non-decreasing: a backward system-clock step (NTP
         * correction, container resync) must not just leave `this.bucket`
         * alone (line below) but also never let `now` itself go backward,
         * or `elapsedInBucket` goes negative and `weight` blows past 1 -
         * `Date.now()` is shared by every `SlidingRate` instance, so one
         * clock correction would otherwise inflate every connection's and
         * every IP's rate at once and mass-trip the limit. */
        const now = Math.max(rawNow, this.lastNow);
        this.lastNow = now;

        const bucket = Math.floor(now / this.windowMs);

        /* Only forward: a backward clock jump (NTP correction, a resync)
         * must not advance the bucket, and must especially not zero `count` -
         * that would give one window with no rate limiting at all, which is
         * the wrong direction to fail an anti-abuse counter in. Advancing
         * only forward means a backward jump instead keeps counting into the
         * bucket already in progress. */
        if (bucket > this.bucket) {
            // Only a bucket that is exactly one behind is still adjacent to
            // the trailing window - anything older has nothing left to weigh.
            this.previousCount = bucket === this.bucket + 1 ? this.count : 0;
            this.bucket = bucket;
            this.count = 0;
        }

        this.count++;

        const elapsedInBucket = now - this.bucket * this.windowMs;
        const weight = (this.windowMs - elapsedInBucket) / this.windowMs;

        return this.count + this.previousCount * weight;
    }
}

/**
 * One address' open-connection count and aggregate message rate, kept
 * together because they share a lifetime: both exist only while the address
 * holds at least one socket, and both used to be separate `Map`s manually
 * kept in sync by `acquireIpSlot`/`releaseIpSlot` - a shape that makes a
 * future third per-IP signal another map to remember to wire into both.
 *
 * The rate is aggregated across every socket the address holds, not tracked
 * per connection: the per-connection limit elsewhere bounds one socket, but
 * `maxConnectionsPerIp` defaults to 200, so without this an address opening
 * many sockets multiplies its effective throughput by however many it holds.
 */
interface IpState {
    connections: number;
    messageRate: SlidingRate;
    /** Upgrade attempts, whether or not they went on to hold a slot. */
    attemptRate: SlidingRate;
    /** Last time this address touched its slot - see `IP_STATE_IDLE_MS`. */
    lastSeen: number;
}

const ipState = new Map<string, IpState>();

/**
 * The window connection attempts are counted over.
 *
 * Ten seconds rather than the one second the message rates use, because what
 * this bounds is a reconnect storm, which is spread over seconds by the
 * clients' own backoff and by how long each spends solving its proof of work.
 * A one-second window would call the front half of one abuse.
 */
const ATTEMPT_WINDOW_MS = 10_000;

/** This address' state, created on first touch. */
function ipStateFor(ip: string): IpState {
    let state = ipState.get(ip);

    if (!state) {
        state = {
            connections: 0,
            messageRate: new SlidingRate(RATE_WINDOW_MS),
            attemptRate: new SlidingRate(ATTEMPT_WINDOW_MS),
            lastSeen: Date.now(),
        };
        ipState.set(ip, state);
    }

    return state;
}

/**
 * How long an address' state survives after its last connection closes.
 *
 * `SlidingRate` already decays on its own - a bucket nobody hits ages out the
 * instant the trailing window passes it. The only reason to ever delete an
 * entry is memory, not correctness, so this only has to be long enough that
 * closing and immediately reopening a socket cannot hand an address a fresh
 * counter: a client that disconnects and reconnects faster than this still
 * finds its own rate history waiting for it. Ten seconds is comfortably
 * longer than any reconnect loop worth running and comfortably shorter than
 * worth worrying about for a genuinely departed address.
 */
const IP_STATE_IDLE_MS = 10_000;

const ipStateSweeper = setInterval(() => {
    const now = Date.now();
    for (const [ip, state] of ipState) {
        if (state.connections === 0 && now - state.lastSeen > IP_STATE_IDLE_MS)
            ipState.delete(ip);
    }
}, IP_STATE_IDLE_MS);

/* Unref'd: this sweep exists for memory, not correctness, so it has no business
 * keeping the process alive. Bare, it was one of four timers armed at import
 * time that `app.close()` had no way to reach - a SIGTERM that never exits, and
 * a test file that boots the app and then hangs. */
ipStateSweeper.unref?.();

export const ipLockout = new EscalatingLockout<string>(
    config.security.websocket.lockout,
);

/**
 * Stops the timers this module arms at import time.
 *
 * Called from the `websocket` plugin's `onClose`, which is the closest thing
 * these singletons have to an owner. They stay module-level - `ipLockout` is
 * shared by `fetch`, the route handler and `pow.getDifficulty`, and threading it
 * through all three buys nothing - but a process that cannot exit is worse than
 * a singleton, so shutting them down is at least reachable now.
 *
 * Note what this does *not* fix: two Fastify instances in one process share
 * `ipState` and `ipLockout` through Bun's module cache, so one instance's
 * traffic can lock out the other's clients. That is a property of the state
 * being module-level, not of the timers, and it needs the state itself to move
 * onto the plugin.
 */
export function disposeLifecycleTimers() {
    clearInterval(ipStateSweeper);
    ipLockout.dispose();
}

/* Every operation dispatched and not yet settled, across all connections. */
const inFlight = new Set<Promise<unknown>>();

/**
 * Waits for the operations already dispatched to finish, up to `timeoutMs`.
 *
 * For a shutdown. Stopping the server drops the sockets but not the handlers
 * they had queued, and a placement awaiting `authorize()`'s database round
 * trip resumed after the canvas' final sync had run: written to the canvas,
 * never flushed, and the player told nothing because the socket was gone. The
 * websocket plugin closes before the canvas one, so waiting here is what puts
 * those writes ahead of the final flush.
 */
export async function drainOperations(timeoutMs: number) {
    if (!inFlight.size) return;

    await Promise.race([
        Promise.allSettled([...inFlight]),
        Bun.sleep(timeoutMs),
    ]);
}

/**
 * The optional persistence layer for `ipLockout`, wired up by
 * `attachLockoutStore` from the `websocket` plugin's boot (only when
 * `REDIS_URL` is set) and left `null` otherwise, which is exactly what
 * `violation()`'s `lockoutStore?.save(...)` below already treats as
 * "persistence is off" - the in-memory-only behaviour this file always had.
 */
let lockoutStore: LockoutStore | null = null;

export function attachLockoutStore(store: LockoutStore | null) {
    lockoutStore = store;
}

/* Why a strike was recorded. Carried into the log line and the webhook because
 * a lockout is reported by the player it hit ("I just opened the site and got
 * blocked"), and without this the server cannot say which rule fired - the
 * lockout is the only thing that leaves a trace, three strikes after the fact. */
export type ViolationReason =
    | "origin_missing"
    | "pow_nonce"
    | "pow_malformed"
    | "non_binary"
    | "packet_size"
    | "rate_limit"
    | "missing_timestamp"
    | "payload_shape"
    | "unknown_operation"
    | "decode_failed"
    | "jwt_invalid";

// Records a violation and, only when it actually arms or escalates a lockout,
// fires the (optional) security webhook. Fire-and-forget with a swallowed
// catch so a webhook hiccup never touches the socket path.
export function violation(
    ip: string,
    address: string,
    reason: ViolationReason,
    log: FastifyBaseLogger,
) {
    const transition = ipLockout.recordViolation(ip);

    /* Safe to label: ViolationReason is a closed union, so this cannot grow
     * with traffic the way a label carrying an address would. */
    metrics.ws.violations.inc(reason);

    /* `address` is the one that actually struck - logged alongside `ip`
     * (what the lockout and the PoW price are keyed by) because the two
     * read apart for an IPv6 caller: `ip` is the /64 a strike here counts
     * against, `address` is which one inside it sent this particular
     * envelope. Losing the second would leave `ws.violation` naming only
     * the shared prefix, with no way to tell which address in it to look
     * at. */
    log.warn(
        {
            ip,
            address,
            reason,
            strikes: ipLockout.activeViolationCount(ip),
            lockedOut: transition !== null,
        },
        "ws.violation",
    );

    if (transition) {
        webhook.security
            .lockout({
                ip,
                address,
                reason,
                tier: transition.tier,
                durationMs: transition.durationMs,
            })
            .catch(() => {});

        // Fire-and-forget for the same reason the webhook above is: Redis
        // being slow or down must not hold up the socket that just earned
        // this lockout, and losing one persistence write costs at most that
        // one address' remaining sentence on the next restart - not the
        // lockout itself, which is already armed in memory regardless.
        lockoutStore
            ?.save({
                ip,
                until: Date.now() + transition.durationMs,
                tier: transition.tier,
            })
            .catch((err) => log.error({ err, ip }, "lockout.persist_failed"));
    }
}

/**
 * Tracks how far one connection's clock sits from ours, and returns the offset
 * to carry into the next envelope.
 *
 * This used to be an enforcement rule: an envelope stamped outside
 * `maxPastDrift`/`maxFutureDrift` of server time closed the socket **and** cost
 * the address a strike. That made the player's wall clock a protocol
 * requirement, which is not something a player has any control over - a Windows
 * desktop resyncs about once a week and is routinely seconds fast, and every
 * frame it sends in that state is a strike. Three of them - a reload, a tab
 * switch, an "online" event - and the whole address is locked out of the game
 * for escalating minutes, having done nothing. A network stall gets there the
 * same way from the other side: frames already queued in the send buffer land
 * with timestamps as old as the stall.
 *
 * Nothing on the server reads this timestamp - it feeds no cooldown, no
 * ordering, no persistence - so the only thing enforcement bought was the
 * replay of a frame inside a live socket, which the per-user cooldown already
 * bounds. It is telemetry now: the skew is logged (once per connection, plus
 * any later jump) so a desynced population stays visible, and the offset is
 * re-based on each jump so a clock that steps mid-session doesn't spam.
 */
function observeClock({
    clientTimestamp,
    previousOffset,
    ip,
    log,
}: {
    clientTimestamp: number;
    previousOffset: number | null;
    ip: string;
    log: FastifyBaseLogger;
}): number {
    const { maxPastDrift, maxFutureDrift } = config.security.websocket;
    const offset = clientTimestamp - Date.now();

    // First envelope: this is the connection's baseline, whatever it is.
    if (previousOffset === null) {
        if (offset > maxFutureDrift || offset < -maxPastDrift)
            log.info({ ip, offsetMs: offset }, "ws.clock_skew");

        return offset;
    }

    if (
        offset > previousOffset + maxFutureDrift ||
        offset < previousOffset - maxPastDrift
    )
        log.info(
            { ip, offsetMs: offset, previousOffsetMs: previousOffset },
            "ws.clock_jump",
        );

    return offset;
}

export function acquireIpSlot(ip: string): boolean {
    const current = ipStateFor(ip);
    if (current.connections >= config.security.websocket.maxConnectionsPerIp)
        return false;

    current.connections++;
    current.lastSeen = Date.now();
    return true;
}

/**
 * Whether this address may make another upgrade attempt right now.
 *
 * `maxConnectionsPerIp` bounds sockets held *at once*, and nothing bounded how
 * often an address could open one: open, close, open again releases the slot
 * each time, so the cap never bites. Every attempt with a cookie pays for an
 * ES256 verify and a repository read in `fetch` before anything else can
 * refuse it, so the rate of attempts is the rate that cost is bought at.
 *
 * Not a strike, for the reason the origin mismatch and the clock are not: a
 * reconnect storm - a redeploy, a network coming back for a whole office - is
 * made of honest clients, all retrying at once with no jitter to spread them.
 * It is a refusal the client retries on its own backoff, and it is sized
 * (`maxConnectAttemptsPerIp`) to sit above the whole connection cap, so the
 * only address that reaches it is one opening sockets faster than a full house
 * of players could.
 */
export function admitAttempt(ip: string): boolean {
    const state = ipStateFor(ip);
    state.lastSeen = Date.now();

    return (
        state.attemptRate.hit() <=
        config.security.websocket.maxConnectAttemptsPerIp
    );
}

/**
 * Gives back one connection slot.
 *
 * Deliberately does not delete the entry at `connections === 0`: that used
 * to hand the address a fresh `messageRate` on its very next connection,
 * which turned a close-and-immediately-reopen cycle into a way to dodge
 * `maxMessagesPerSecondPerIp` indefinitely without ever recording a strike
 * (the limit is never technically exceeded within a window that keeps
 * getting wiped). The entry - and the rate history with it - now survives
 * until the idle sweep (`IP_STATE_IDLE_MS`) reclaims it.
 */
export function releaseIpSlot(ip: string) {
    const current = ipState.get(ip);
    if (!current) return;

    current.connections = Math.max(0, current.connections - 1);
    current.lastSeen = Date.now();
}

export function ipConnectionCount(ip: string) {
    return ipState.get(ip)?.connections ?? 0;
}

/** This address' aggregate message-rate tracker, created on first use. */
function ipMessageRate(ip: string): SlidingRate {
    /* A socket cannot send before `acquireIpSlot` has run for its IP, so this
     * entry always exists in practice - `ipStateFor` keeps this correct rather
     * than throwing if that ever stops being true, and lifecycle.test.ts
     * relies on exactly this path to drive the aggregate-rate tests without
     * driving the whole fetch()/open() admission handshake first. */
    return ipStateFor(ip).messageRate;
}

/**
 * How many messages a second this address may send across every socket.
 *
 * A floor that grows with the sockets it holds. A flat figure contradicted
 * `maxConnectionsPerIp`: 200 sockets are allowed, but at the default 500ms
 * cooldown a player who is painting sends about two messages a second (their
 * placements and a ping), so a flat 100 was the budget of some 45 of them - and
 * a school or a mobile carrier's NAT holds more than that. The address-wide
 * limit exists for the abuser who opens many sockets to multiply what one is
 * allowed; it was never meant to be a ceiling on how many players may share an
 * address.
 *
 * Read off the connection count at the moment of the check, which is what a
 * reconnect storm needs too: every socket that has sent anything already holds
 * a slot, so the allowance is there before the burst of first pings is.
 */
function ipMessageLimit(ip: string): number {
    const { maxMessagesPerSecondPerIp, ipRatePerConnection } =
        config.security.websocket;

    return Math.max(
        maxMessagesPerSecondPerIp,
        (ipState.get(ip)?.connections ?? 0) * ipRatePerConnection,
    );
}

/**
 * Everything one connection remembers between messages.
 *
 * Was a set of closure variables in the route handler, which is fine right up
 * until the socket has to come from somewhere that has no route handler. On
 * `Bun.serve` this is `ws.data`.
 */
export interface SocketState {
    connection: SocketConnection;
    /** Whether this socket holds a per-IP connection slot to give back. */
    slotHeld: boolean;
    /**
     * Refused by the connection cap before the upgrade, and upgraded only so
     * the refusal can be a close code - see `fetch()` in `plugin.ts`.
     */
    capped: boolean;
    /**
     * This socket's outbound queue as of the last sample tick.
     *
     * Written by the transport, which is the only thing that can measure it,
     * and remembered rather than read on demand because by the time a socket
     * closes the figure is gone - see the sampler in `plugin.ts`.
     *
     * Overwritten every tick, not ratcheted up: an all-time maximum stays
     * elevated for the rest of a connection's life after one transient spike
     * that never crossed the hard limit, so a socket closing minutes or hours
     * later for an unrelated reason (rotation, idle timeout, a normal
     * disconnect) would still get blamed as a backpressure drop. A reading
     * this stale is not evidence of anything happening at close time.
     */
    peakBuffered: number;
    tid: TemporaryId;
    challenge: string;
    difficulty: number;
    solved: boolean;
    powTimer: ReturnType<typeof setTimeout> | null;
    rotationTimer: ReturnType<typeof setTimeout> | null;
    messagesSinceConnect: number;
    messageRate: SlidingRate;
    /** This connection's clock as observed, not as assumed - `observeClock`. */
    clockOffset: number | null;
    /**
     * This connection's own operation queue.
     *
     * Envelopes are decoded and validated as they arrive, but the handler
     * they dispatch to is queued behind this rather than fired standalone -
     * two `pixel` envelopes decoded back-to-back must not run concurrently,
     * or the second one's cooldown check can run (and pass) before the first
     * one has charged it. The handler's own `.catch` turns a rejection into
     * an error envelope before it reaches the queue, so one bad handler can
     * never wedge the ones queued after it - the same `SerialQueue` this
     * pattern was extracted from for `CanvasService.exclusive` and friends.
     */
    pending: SerialQueue;
}

/**
 * Priced against this address' connection count as it stands right now.
 *
 * Exported so `openSocket` can call it again once `open()` has actually
 * reserved this connection's slot - `createSocketState` runs in `fetch()`,
 * before that slot exists, so a difficulty computed only there is priced
 * against a count that has not yet counted this connection or any sibling
 * racing it in over the same burst. See `openSocket`'s own doc comment for
 * why it is the one call site.
 */
export function computeDifficulty(connection: SocketConnection) {
    return pow.getDifficulty({
        /* Sockets, not signed-in players: difficulty is priced against
         * load, and load is made of connections. */
        onlineCount: clients.all.size,
        ipConnectionCount: ipConnectionCount(connection.ip),
        recentLockouts: ipLockout.lockoutTier(connection.ip),
    });
}

export function createSocketState(connection: SocketConnection): SocketState {
    return {
        connection,
        slotHeld: false,
        capped: false,
        peakBuffered: 0,
        tid: new TemporaryId(),
        challenge: pow.generate(),
        /* Placeholder - `openSocket` is the only function that ever sends a
         * challenge, and it computes and overwrites this itself (see its own
         * doc comment) before anything reads the field. Computing it here too
         * would be a wasted call on every upgrade for a value nothing sees. */
        difficulty: 0,
        solved: false,
        powTimer: null,
        rotationTimer: null,
        messagesSinceConnect: 0,
        messageRate: new SlidingRate(RATE_WINDOW_MS),
        clockOffset: null,
        pending: new SerialQueue(),
    };
}

/**
 * Sends the proof-of-work challenge and starts the clock on solving it.
 *
 * Computes `state.difficulty` itself, here, rather than trusting a caller to
 * have set it first - `createSocketState`'s own `difficulty: 0` runs in
 * `fetch()`, before the slot for this connection is actually reserved (see
 * `open()`'s own admission check in `plugin.ts`), so a difficulty computed
 * there prices against a pre-burst count. Folding the
 * computation into the one function that ever sends a challenge means there
 * is no second step to skip: nothing can send an unpriced challenge without
 * also being the call that priced it.
 */
export function openSocket(socket: AppSocket, state: SocketState) {
    state.difficulty = computeDifficulty(state.connection);

    socket.send(
        JSON.stringify({
            challenge: state.challenge,
            difficulty: state.difficulty,
        }),
    );

    // Not a violation: a handshake that never completes is a slow device, not
    // an attack - and the difficulty this connection was issued is a
    // server-side decision the client had no say in. Punishing it means every
    // phone that misses the window feeds the very signal that raises the
    // difficulty further. The unsolved socket costs one connection slot, which
    // `maxConnectionsPerIp` already bounds. `TRY_AGAIN`, not 1008: the client
    // reads 1008 as a breach and gives up, and the next challenge has the
    // same odds as this one, so it should simply be asked again.
    state.powTimer = setTimeout(() => {
        if (!state.solved)
            socket.close(SocketCloseCode.TRY_AGAIN, "pow timeout");
    }, pow.TIMEOUT);
}

/** How far either side of `rotation.intervalMs` a connection's rotation falls. */
const ROTATION_JITTER = 0.2;

/**
 * When this connection rotates: the configured interval, jittered.
 *
 * A fixed interval kept a deploy's cohort together for good - everybody
 * reconnects within seconds of the restart, solves within seconds of each
 * other, and so rotated within seconds of each other every interval after,
 * a reconnect, a proof of work, a snapshot fetch and a `register()` each, all
 * at once. Spread over ±20%, the herd thins out on its first rotation.
 */
export function rotationDelay(random = Math.random): number {
    const base = config.security.websocket.rotation.intervalMs;
    return Math.round(base * (1 + ROTATION_JITTER * (random() * 2 - 1)));
}

/**
 * The first message: the nonce answering the challenge.
 *
 * Answers whether the connection is now solved, so the caller can go on to
 * register it.
 */
export function handleHandshake(
    socket: AppSocket,
    state: SocketState,
    data: ArrayBuffer | Uint8Array,
): boolean {
    const { ip, address, log } = state.connection;

    try {
        const text = new TextDecoder().decode(data);
        const { nonce } = JSON.parse(text);

        if (!nonce || !pow.check(state.challenge, nonce, state.difficulty)) {
            violation(ip, address, "pow_nonce", log);
            socket.close(1008);
            return false;
        }

        state.solved = true;
        if (state.powTimer) clearTimeout(state.powTimer);
    } catch {
        violation(ip, address, "pow_malformed", log);
        socket.close(1007);
        return false;
    }

    state.rotationTimer = setTimeout(() => {
        /* Behind whatever this connection is still running, the same way the
         * message-count rotation below closes on `dispatched.finally` rather
         * than straight away.
         *
         * Two triggers for one rotation, and only one of them used to wait: this
         * timer fired on its own schedule and closed the socket mid-`await`
         * inside a queued handler, which then resumed against a socket that was
         * already going. Nothing crashes today only because `pixel.op.ts`
         * happens to check `readyState` before its ack - the `WebSocketOperation`
         * type asks that of nobody. An empty task is the queue's own drain
         * barrier: it runs after everything queued before it, and costs a
         * microtask when there is nothing to wait for. */
        void state.pending
            .run(() => {})
            .then(() =>
                socket.close(
                    SocketCloseCode.SERVICE_RESTART,
                    "session rotation",
                ),
            );
    }, rotationDelay());

    return true;
}

/**
 * Checks every `SlidingRate` in `checks` against its limit, striking and
 * closing the socket on the first violation. Returns whether one fired, so
 * the caller stops there.
 *
 * Takes a list rather than one `(rate, limit, strike)` triple so the per-connection and
 * per-IP checks in `handleEnvelope` - and any future per-something check -
 * are one call site instead of one copy-pasted `if` block each, which is how
 * they'd drift apart on the next edit to any of them.
 */
function enforceRate(
    socket: AppSocket,
    ip: string,
    address: string,
    log: FastifyBaseLogger,
    checks: { rate: SlidingRate; limit: number; strike: boolean }[],
    now: number,
): boolean {
    for (const { rate, limit, strike } of checks) {
        if (rate.hit(now) <= limit) continue;

        /* A strike only for what one connection can be blamed for. The
         * address-wide total is a sum over sockets that may belong to any
         * number of people, and the socket that happens to tip it is not the
         * one that caused it - so it is closed and counted, and left off the
         * lockout counter, which would otherwise arm against a whole shared
         * address for what a crowd did between them. */
        /* The code says which of the two it was, since the client has to
         * know: a breach is not retried, the crowd's limit is. */
        if (strike) {
            violation(ip, address, "rate_limit", log);
            socket.close(1008, "rate limit");
        } else {
            metrics.ws.ipRateCloses.inc();
            log.warn({ ip, limit }, "ws.ip_rate_limited");
            socket.close(SocketCloseCode.TRY_AGAIN, "rate limit");
        }

        return true;
    }

    return false;
}

/** Every message after the handshake. */
export function handleEnvelope(
    socket: AppSocket,
    state: SocketState,
    operations: WebSocketOperationsMap,
    data: Uint8Array,
    isBinary: boolean,
) {
    const { ip, address, log } = state.connection;

    try {
        if (!isBinary) {
            violation(ip, address, "non_binary", log);
            return socket.close(1003);
        }
        if (!isValidPacket(data.byteLength)) {
            violation(ip, address, "packet_size", log);
            return socket.close(1007);
        }

        const now = Date.now();

        if (
            enforceRate(
                socket,
                ip,
                address,
                log,
                [
                    {
                        rate: state.messageRate,
                        limit: config.security.websocket.maxMessagesPerSecond,
                        strike: true,
                    },
                    // Aggregate across every socket this address holds, not
                    // just this one - see IpState's own doc comment.
                    {
                        rate: ipMessageRate(ip),
                        limit: ipMessageLimit(ip),
                        strike: false,
                    },
                ],
                now,
            )
        )
            return;

        const message = Envelope.decode(data);

        /* Compared as a number, not for truthiness. `timestamp` is an int64,
         * which protobufjs decodes into a `Long` object - and an object is
         * truthy even when it holds zero, so `!message.timestamp` was false
         * for an envelope that carried no timestamp at all. The rule read as
         * enforced and was dead: `missing_timestamp` could not be reached, and
         * a frame with no timestamp went through to `observeClock`, where it
         * looked like a client whose clock is off by the entire Unix epoch. */
        const timestamp = Number(message.timestamp);

        if (!timestamp) {
            violation(ip, address, "missing_timestamp", log);
            return socket.close(1003);
        }

        state.clockOffset = observeClock({
            clientTimestamp: timestamp,
            previousOffset: state.clockOffset,
            ip,
            log,
        });

        if (message.payload !== "client") {
            violation(ip, address, "payload_shape", log);
            return socket.close(1003);
        }

        const { op } = message.client;
        if (op === undefined || !operations.has(op)) {
            violation(ip, address, "unknown_operation", log);
            return socket.close(1003);
        }

        const shouldRotate =
            ++state.messagesSinceConnect >=
            config.security.websocket.rotation.maxMessages;
        if (shouldRotate && state.rotationTimer)
            clearTimeout(state.rotationTimer);

        const runOperation = () =>
            operations.get(op)!({
                socket,
                connection: state.connection,
                message,
                tid: state.tid,
            }).catch((err) => {
                /* Anything that is not a WebSocketError is a bug in the handler,
                 * and it used to be logged and dropped. The client is waiting on a
                 * correlated ack, though, so dropping it is not "the request
                 * failed" but "the connection went quiet": five seconds later the
                 * frontend gives up on the socket, reconnects into the same bug,
                 * and after ten of those tells the player they have no connection.
                 * One bad handler should cost one refused placement, not the
                 * session. */
                if (!(err instanceof WebSocketError))
                    log.error({ err, op }, "ws.operation_failed");

                if (socket.readyState !== SOCKET_OPEN) return;

                socket.send(
                    Envelope.encode({
                        id: state.tid.nextId,
                        timestamp: Date.now(),
                        correlationId: message.id,
                        error:
                            err instanceof WebSocketError
                                ? buildError(err)
                                : // Nothing more specific to say: the client's own
                                  // fallback copy covers it.
                                  { code: ErrorCode.ERROR_CODE_UNSPECIFIED },
                    }).finish(),
                );
            });

        /* Nothing may queue behind a queue that is not draining.
         *
         * `maxMessagesPerSecond` bounds how fast a client may *arrive*; nothing
         * bounded how fast this drains, and the two are not the same number. An
         * operation's handler awaits Postgres (`authorize()`'s session and user
         * reads), so a pool under contention or one uncached lookup is enough for
         * arrival to outpace completion - and every closure waiting its turn
         * holds its envelope. Unbounded, that is server memory growing on
         * ordinary traffic, on every connection hitting the same slow path at
         * once, with nothing in the logs to distinguish it from a busy canvas.
         *
         * Closed, not struck: a backend the player has never heard of being slow
         * is not something they control, the same rule that keeps the clock check
         * and the origin mismatch off the violation counter. `TRY_AGAIN`, like
         * the connection cap, so the client reconnects instead of reading a
         * breach into it. */
        if (state.pending.depth >= MAX_PENDING_OPERATIONS) {
            log.warn(
                { ip, op, depth: state.pending.depth },
                "ws.operation_backlog",
            );

            socket.close(SocketCloseCode.TRY_AGAIN, "operation backlog");
            return;
        }

        // Queued behind this connection's own operations rather than fired
        // standalone - see SocketState.pending's doc comment for why.
        const dispatched = state.pending.run(runOperation);

        // See `drainOperations`.
        inFlight.add(dispatched);
        void dispatched.then(
            () => inFlight.delete(dispatched),
            () => inFlight.delete(dispatched),
        );

        if (shouldRotate)
            dispatched.finally(() =>
                socket.close(
                    SocketCloseCode.SERVICE_RESTART,
                    "session rotation",
                ),
            );

        return dispatched;
    } catch {
        violation(ip, address, "decode_failed", log);
        socket.close(1007);
    }
}

/** Timers a closing connection leaves behind. */
export function disposeSocketState(state: SocketState) {
    if (state.powTimer) clearTimeout(state.powTimer);
    if (state.rotationTimer) clearTimeout(state.rotationTimer);
}

export function buildError(err: WebSocketError) {
    const payload: any = { code: err.statusCode };
    if (err.data?.until) payload.cooldown = { until: err.data.until };
    if (err.data?.bounds) payload.bounds = err.data.bounds;
    /* Length-checked rather than truthiness-checked: `details` is a oneof, so
     * setting an empty palette would still claim that branch and tell the
     * client its season allows no colors at all. */
    const colors = err.data?.colors;
    if (Array.isArray(colors) && colors.length) payload.palette = { colors };
    return payload;
}
