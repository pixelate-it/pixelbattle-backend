import "./extends";
import { loadAnticheat } from "./anticheat";
import { config } from "./config";
import { TESTING } from "./env";

import fastify from "fastify";
import pino from "pino";
import {
    errorHandler,
    hooks,
    plugins,
    rateLimit,
    repository,
    routes,
} from "@core/app";
import { websocket } from "@core/websocket/plugin";
import { getIpAddress, webhook } from "@utils";

/* Each domain registers itself, and this is the one file allowed to reach for
 * a plugin: a plugin is wiring, not part of what a module offers other
 * modules. `modes` was already a leaf import for that reason, back when it was
 * the exception rather than the rule - see the note in any module's barrel. */
import { avatars } from "@modules/avatars/plugin";
import { bans } from "@modules/bans/plugin";
import { canvas } from "@modules/canvas/plugin";
import { game } from "@modules/game/plugin";
import { modes } from "@modules/modes/plugin";
import { oauth2 } from "@modules/auth/plugin";
import { stats } from "@modules/stats/plugin";

import "./hello";

const app = fastify({
    logger:
        process.env.NODE_ENV === "development"
            ? { transport: { target: "pino-pretty" } }
            : {
                  level: process.env.LOG_LEVEL ?? "info",
                  timestamp: pino.stdTimeFunctions.isoTime,
                  serializers: {
                      req(req) {
                          return {
                              method: req.method,
                              url: req.url?.split("?", 1)[0],
                              ip: getIpAddress(req),
                          };
                      },
                  },
              },
    pluginTimeout: 120000,
    /* Fastify 5 mirrors every GET as a HEAD route, and `@fastify/rate-limit`
     * gives each route a counter of its own: switching method after a 429
     * bought a second full budget on every tier. Nothing here is asked for
     * with HEAD. */
    exposeHeadRoutes: false,
});

/* Every webhook post is fire-and-forget; this is where a failed one is told. */
webhook.DiscordWebhook.useLogger(app.log);

/* Registered by hand and in order, because a later plugin reads decorators an
 * earlier one attached. The `dependencies` each declares is what enforces it;
 * this list is what performs it, so the two have to stay in step. */
const BOOT_ORDER = [
    plugins,
    rateLimit,
    avatars,
    repository,
    game,
    canvas,
    modes,
    bans,
    errorHandler,
    stats,
    oauth2,
    websocket,
    hooks,
    routes,
];

/* How long a shutdown may take before the process gives up on it. Under
 * Docker's default 10s stop grace period, so it is our exit rather than
 * SIGKILL that ends a hung close - and above the canvas plugin's own 7.5s
 * bound on its final sync, which is the part worth waiting for. */
const SHUTDOWN_TIMEOUT_MS = 9000;

let shuttingDown = false;

/* Bun installs no handler for SIGTERM, so without one the signal's default
 * disposition killed the process outright and `app.close()` never ran: no
 * `onClose` hook, so no final `sync()`, and every pixel placed since the last
 * 15s flush was lost on every deploy - a clean stop behaved exactly like a
 * crash. Once, not on: a second signal while closing is ignored rather than
 * racing a second close, and the timeout below is what bounds a stuck one. */
function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) return;
    shuttingDown = true;

    app.log.info({ signal }, "shutdown.started");

    setTimeout(() => {
        app.log.error({ signal }, "shutdown.timed_out");
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    app.close().then(
        () => process.exit(0),
        (err) => {
            app.log.error(err, "shutdown.failed");
            process.exit(1);
        },
    );
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

(async () => {
    try {
        await boot();
    } catch (err) {
        // Uncaught here, this was a top-level promise rejection: Bun logs a
        // warning but does not reliably exit non-zero, so a plugin that
        // throws during registration (or listen() failing on an occupied
        // port) could leave the process alive and bound to nothing, with no
        // signal for an orchestrator to restart it on.
        app.log.error(err, "boot.failed");
        process.exit(1);
    }
})();

async function boot() {
    const anticheat = await loadAnticheat(
        config.anticheatMode,
        !config.isDev && !TESTING,
    );
    app.decorate("anticheat", anticheat);
    if (anticheat) app.addHook("onClose", async () => anticheat.close());
    app.log.info({ enabled: !!anticheat }, "anticheat.ready");

    const startedAt = Date.now();
    const timings: { plugin: string; ms: number }[] = [];

    for (const [index, decorator] of BOOT_ORDER.entries()) {
        /* Through the logger, not a raw stdout overwrite: a plugin's own
         * registration can log (canvas replaying a recording, the socket
         * server binding its port), and those go through this same pino
         * stream. A hand-rolled progress line lived outside it and had no
         * newline of its own, so such a log landed mid-line and corrupted
         * both messages instead of printing after it. */
        app.log.info(
            {
                plugin: decorator.name,
                index: index + 1,
                total: BOOT_ORDER.length,
            },
            "boot.loading_plugin",
        );

        const at = Date.now();
        await app.register(decorator);
        timings.push({ plugin: decorator.name, ms: Date.now() - at });
    }

    /* Through the logger rather than console.log, so boot lines carry the same
     * timestamps and level as everything after them - and so a production
     * deployment gets them as JSON like the rest, instead of one bare string
     * in the middle of a structured stream.
     *
     * The slowest plugin is named because it is nearly always `canvas`
     * replaying the season's recording, and when it is not, that is the
     * interesting part of a slow boot. */
    const slowest = timings.reduce((worst, one) =>
        one.ms > worst.ms ? one : worst,
    );

    app.log.info(
        {
            plugins: timings.length,
            ms: Date.now() - startedAt,
            slowest: `${slowest.plugin} (${slowest.ms}ms)`,
        },
        "boot.plugins_loaded",
    );

    /* Not logged here: Fastify announces every address it bound, at info, on
     * its own. Repeating it would be the third line saying the same thing. */
    await app.listen({
        host: "0.0.0.0",
        port: process.env.LISTEN_PORT
            ? parseInt(process.env.LISTEN_PORT)
            : 8080,
    });
}
