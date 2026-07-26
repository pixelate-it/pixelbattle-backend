import fp from "fastify-plugin";
import fastifyStatic from "@fastify/static";
import { AvatarService } from "@modules/avatars";
import { join } from "path";
import { config } from "@core/config";

declare module "fastify" {
    interface FastifyInstance {
        avatars: AvatarService;
    }
}

export const avatars = fp(
    async function avatars(app) {
        const dir = join(process.cwd(), config.avatars.dir);

        const service = await AvatarService.create(app, dir);
        await app.register(fastifyStatic, {
            root: dir,
            prefix: "/avatars",
            /* Filenames are the sha256 of their own contents, so a given URL
             * can never change. Letting the CDN and the browser keep them
             * forever is most of what a separate avatar service would buy. */
            maxAge: 31536000000,
            immutable: true,
        });

        app.addHook("onClose", () => service.destroy());
        app.decorate("avatars", service);
    },
    {
        name: "avatars",
        dependencies: ["plugins"],
    },
);
