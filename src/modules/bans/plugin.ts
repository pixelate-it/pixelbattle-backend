import fp from "fastify-plugin";
import { BanService } from "./service";

export const bans = fp(
    async function bans(app) {
        const service = await BanService.create(app);
        app.addHook("onClose", () => service.destroy());
    },
    {
        name: "bans",
        dependencies: ["repository"],
    },
);
