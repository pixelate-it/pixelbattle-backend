import fp from "fastify-plugin";
import { ModeService } from "@modules/modes";
import { onlineCount } from "./websocket";

declare module "fastify" {
    interface FastifyInstance {
        modes: ModeService;
    }
}

/**
 * Arms the season's modes.
 *
 * After `canvas`, because a mode's state is rebuilt from the canvas the
 * recording just replayed - and specifically after that plugin has run
 * `games.attach()`, which may have regrown a canvas that came back smaller
 * than the database says. Recovering against the un-regrown one would rebuild
 * a mode's state from a fraction of the season.
 *
 * The online count is handed in rather than imported by the modes module: the
 * websocket plugin owns it, and the modes module is imported *by* the canvas
 * operation the websocket plugin dispatches to.
 */
export const modes = fp(
    async function modes(app) {
        const service = ModeService.create(app, onlineCount);

        service.recover();

        app.addHook("onClose", async () => service.destroy());
        app.decorate("modes", service);
    },
    { name: "modes", dependencies: ["repository", "game", "canvas"] },
);
