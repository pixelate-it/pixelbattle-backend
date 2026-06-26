import "./extends";

import fastify from "fastify";
import pino from "pino";
import { konsole } from "@utils";
import {
    canvas,
    errorHandler,
    game,
    hooks,
    oauth2,
    plugins,
    repository,
    routes,
    websocket
} from "@core/app";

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
                              ip: req.headers["cf-connecting-ip"] ?? req.ip
                          };
                      }
                  }
              },
    pluginTimeout: 120000
});

(async () => {
    for (const decorator of [
        plugins,
        repository,
        game,
        canvas,
        errorHandler,
        oauth2,
        websocket,
        hooks,
        routes
    ]) {
        konsole.write(`Loading "${decorator.name}" plugin...`);
        await app.register(decorator);
        konsole.clearLine();
        konsole.returnCursor();
    }

    console.log("All plugins successfully loaded!");

    app.listen({
        host: "0.0.0.0",
        port: process.env.LISTEN_PORT ? parseInt(process.env.LISTEN_PORT) : 8080
    }).then(console.log);
})();

process.on("SIGINT", async () => {
    await app.close();
    process.exit(0);
});

process.on("SIGTERM", async () => {
    await app.close();
    process.exit(0);
});
