import "./extends";

import fastify from "fastify";
import pino from "pino";
import { konsole } from "@utils";
import { errorHandler, hooks, plugins, repository, routes } from "@core/app";
import { websocket } from "@core/websocket/plugin";

/* Each domain now registers itself. `modes` is a leaf import rather than a
 * barrel one - see the note in that file. */
import { avatars } from "@modules/avatars";
import { bans } from "@modules/bans";
import { canvas } from "@modules/canvas";
import { game } from "@modules/game";
import { modes } from "@modules/modes/plugin";
import { oauth2 } from "@modules/auth";
import { stats } from "@modules/stats";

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
    const startedAt = Date.now();
    const timings: { plugin: string; ms: number }[] = [];

    for (const [index, decorator] of BOOT_ORDER.entries()) {
        konsole.progress(
            `loading ${decorator.name} (${index + 1}/${BOOT_ORDER.length})`,
        );

        const at = Date.now();
        await app.register(decorator);
        timings.push({ plugin: decorator.name, ms: Date.now() - at });
    }

    // Leaves the line clean before anything worth reading is printed on it.
    konsole.endProgress();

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
})();
