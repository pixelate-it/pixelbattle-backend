import "./extends";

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
                              url: req.url,
                              ip: req.headers["cf-connecting-ip"] ?? req.ip,
                          };
                      },
                  },
              },
    pluginTimeout: 120000,
});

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
