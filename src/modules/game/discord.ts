import type { FastifyBaseLogger } from "fastify";
import { config } from "@core/config";
import type { MongoGame } from "./entity";

const API_URL = "https://discord.com/api/v10";

/**
 * How long one call to Discord may take before it is abandoned.
 *
 * Not a nicety. `tick()` awaits these directly - `start()`, `end()` and
 * `reconcileEvents()` all do - and holds `ticking` for the duration. A socket
 * that is accepted and then never answered (a stalled proxy, a black-holed
 * route) leaves a bare `fetch` pending forever, so `ticking` never clears, every
 * later tick returns at `if (this.ticking)`, and no game starts or ends again
 * for the life of the process. Nothing about the server looks wrong; the
 * schedule simply stops. Neither the 429 retry nor the catch below covers it,
 * because nothing ever settles.
 *
 * Generous rather than tight: Discord is a mirror and being slow is not a
 * failure, so this is the point past which a hung connection is more expensive
 * than the mirror is worth. Aborting lands in the same catch every other
 * failure does, and the tick retries whatever is still missing an event id.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/* https://discord.com/developers/docs/resources/guild-scheduled-event */
enum EntityType {
    External = 3,
}

enum PrivacyLevel {
    GuildOnly = 2,
}

export enum EventStatus {
    Scheduled = 1,
    Active = 2,
    Completed = 3,
    Cancelled = 4,
}

interface EventTimes {
    scheduled_start_time: string;
    scheduled_end_time: string;
}

interface EventPayload extends Partial<EventTimes> {
    name: string;
    description: string;
    entity_type: EntityType;
    privacy_level: PrivacyLevel;
    entity_metadata: { location: string };
}

/**
 * Mirrors games onto the guild's scheduled-event list.
 *
 * Every method logs and swallows its failures: Discord is an announcement
 * surface, not the source of truth, so an outage must never block a game from
 * being created or from starting. Games left without an event id are retried
 * by the scheduler tick.
 */
export class GameEvents {
    constructor(private readonly logger: FastifyBaseLogger) {}

    private get enabled() {
        return (
            config.discord.events.enabled &&
            !!config.oauth2.discord.bot.token &&
            !!config.oauth2.discord.guildId
        );
    }

    /**
     * Discord requires an end time on external events, but a game may be
     * open-ended - those advertise a nominal duration.
     *
     * `times` must be false once the event has left SCHEDULED: Discord
     * rejects a PATCH that touches `scheduled_start_time` on an ACTIVE or
     * COMPLETED event, and that rejection would take the name and description
     * down with it. Marking the event COMPLETED is what records the real end
     * time - Discord stamps it itself, which is why `endedAt` never has to be
     * sent.
     */
    private payload(game: MongoGame, times = true): EventPayload {
        const startsAt = game.startsAt.getTime();
        const endsAt =
            game.endsAt?.getTime() ?? startsAt + config.game.nominalDurationMs;

        return {
            name: game.name,
            description: `${game.width}x${game.height} canvas, ${game.cooldown}ms cooldown.`,
            ...(times && {
                scheduled_start_time: new Date(startsAt).toISOString(),
                scheduled_end_time: new Date(endsAt).toISOString(),
            }),
            entity_type: EntityType.External,
            privacy_level: PrivacyLevel.GuildOnly,
            entity_metadata: { location: config.frontend.origin },
        };
    }

    /** Returns the new event id, or null if it could not be created. */
    async create(game: MongoGame): Promise<string | null> {
        if (!this.enabled) return null;

        const { data: event } = await this.request<{ id: string }>(
            "POST",
            `/guilds/${config.oauth2.discord.guildId}/scheduled-events`,
            this.payload(game),
        );

        if (event) {
            this.logger.info(
                { game: game.id.toString(), event: event.id },
                "game.discord_event_created",
            );
        }

        return event?.id ?? null;
    }

    /** Pushes the game's current parameters onto its existing event. */
    async update(game: MongoGame, status?: EventStatus) {
        if (!this.enabled || !game.discordEventId) return;

        // Times are only editable while the event is still SCHEDULED, which
        // is exactly while the game has not started.
        const times = !game.startedAt;

        await this.request(
            "PATCH",
            `/guilds/${config.oauth2.discord.guildId}/scheduled-events/${game.discordEventId}`,
            status
                ? { ...this.payload(game, times), status }
                : this.payload(game, times),
        );
    }

    /** Returns true when the event was deleted rather than closed out. */
    async cancel(game: MongoGame): Promise<boolean> {
        if (!this.enabled || !game.discordEventId) return false;

        /* A scheduled event can be deleted outright. One that already went
         * ACTIVE cannot: Discord only allows ACTIVE -> COMPLETED, so a
         * CANCELLED here would be rejected and leave the event live forever. */
        if (game.startedAt) {
            await this.update(game, EventStatus.Completed);
            return false;
        }

        const { ok, status } = await this.request(
            "DELETE",
            `/guilds/${config.oauth2.discord.guildId}/scheduled-events/${game.discordEventId}`,
        );

        /* A 404 is an event that is already gone - deleted by hand in the
         * guild - which is what the caller wanted. Counted as a failure, the
         * game kept its event id and the tick retried a delete that could
         * never succeed. */
        return ok || status === 404;
    }

    /**
     * `ok` and `data` are reported separately because a successful DELETE (or
     * any 204) has no body: collapsing that into `data === null` made a
     * request that failed indistinguishable from one that simply succeeded
     * with nothing to return, which is what let `cancel()` above claim
     * success unconditionally.
     */
    private async request<T>(
        method: string,
        path: string,
        body?: unknown,
        attempt = 0,
    ): Promise<{ ok: boolean; data: T | null; status: number | null }> {
        try {
            const response = await fetch(`${API_URL}${path}`, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bot ${config.oauth2.discord.bot.token}`,
                },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });

            // One retry is enough: the scheduler tick retries anything that is
            // still missing an event id, so we never need to block for long.
            if (response.status === 429 && attempt === 0) {
                const { retry_after: retryAfter } = (await response
                    .json()
                    .catch(() => ({ retry_after: 1 }))) as {
                    retry_after?: number;
                };

                await Bun.sleep(Math.min((retryAfter ?? 1) * 1000, 10_000));

                return this.request<T>(method, path, body, attempt + 1);
            }

            if (!response.ok) {
                this.logger.warn(
                    {
                        method,
                        path,
                        status: response.status,
                        body: await response.text().catch(() => ""),
                    },
                    "game.discord_event_failed",
                );

                return { ok: false, data: null, status: response.status };
            }

            if (response.status === 204)
                return { ok: true, data: null, status: 204 };

            return {
                ok: true,
                data: (await response.json()) as T,
                status: response.status,
            };
        } catch (err) {
            this.logger.warn({ method, path, err }, "game.discord_event_error");

            return { ok: false, data: null, status: null };
        }
    }
}
