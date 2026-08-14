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

(async () => {
    for (const decorator of [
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
    ]) {
        konsole.write(`Loading "${decorator.name}" plugin...`);
        await app.register(decorator);
        konsole.clearLine();
        konsole.returnCursor();
    }

    console.log("All plugins successfully loaded!");

    app.listen({
        host: "0.0.0.0",
        port: process.env.LISTEN_PORT
            ? parseInt(process.env.LISTEN_PORT)
            : 8080,
    }).then(console.log);
})();
