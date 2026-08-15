import fp from "fastify-plugin";
import { ModeService } from "./service";
// Leaf import, not the @core/app barrel - see the note on the cycle below.
// Leaf import: the barrel would close a cycle back through pixel.op.ts.
import { onlineCount } from "@core/websocket/clients";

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
 * The online count is handed to the service rather than imported by it: the
 * websocket plugin owns it, and the modes module is imported *by* the canvas
 * operation the websocket plugin dispatches to. That is also why this file is
 * deliberately **not** re-exported from `./index` the way every other module's
 * plugin is - the barrel is what pixel.op.ts imports, so re-exporting would
 * close the loop websocket -> canvas -> pixel.op -> modes -> websocket. Load
 * it as `@modules/modes/plugin`.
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
