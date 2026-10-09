import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { join } from "path";
import fastifyHelmet from "@fastify/helmet";
import fastifyCookie from "@fastify/cookie";
import fastifyCors from "@fastify/cors";
import fastifyJwt from "@fastify/jwt";
import { config } from "@core/config";
import type { MongoUser } from "@modules/users";

declare module "@fastify/jwt" {
    interface FastifyJWT {
        payload: {
            sub: string;
            sid: string;
        };

        /**
         * What `request.user` is, for this app: the player, or nobody.
         *
         * Declared here rather than alongside `request.auth` in `bindUser`,
         * because this is the interface `@fastify/jwt` types `request.user`
         * *from* - and left to itself it types it as the payload above, which
         * is not what lives there. `decoratorName: "auth"` moves the plugin's
         * own value out of the way at run time; this is the same move for the
         * types, and without it the two declarations of `user` disagree.
         *
         * That disagreement was latent for a long time. It only surfaced when
         * the module barrels were thinned and the program's file order
         * changed, which is a good argument for not having relied on file
         * order.
         */
        user: MongoUser | null;
    }
}

export const plugins = fp(
    async function plugins(app: FastifyInstance) {
        const [privateKey, publicKey] = await Promise.all([
            Bun.file(
                join(process.cwd(), config.security.jwt.privateKey),
            ).text(),
            Bun.file(join(process.cwd(), config.security.jwt.publicKey)).text(),
        ]);

        await app.register(fastifyHelmet, {
            contentSecurityPolicy: false,
            crossOriginResourcePolicy: { policy: "cross-origin" },
        });

        await app.register(fastifyCors, {
            origin: config.frontend.origin,
            credentials: true,
            methods: ["GET", "PUT", "POST", "PATCH", "DELETE", "OPTIONS"],
            allowedHeaders: ["Content-Type"],
            /* A cross-origin `fetch` sees only the CORS-safelisted response
             * headers unless told otherwise - the history frame's corner
             * (`GET /pixels/history.png`), the snapshot's freshness
             * (`GET /pixels.png`) and the heat map's version, which the
             * client compares to skip redrawing an unchanged one, would all
             * arrive as null. */
            exposedHeaders: [
                "X-Canvas-Min-X",
                "X-Canvas-Min-Y",
                "X-Image-Current-At",
                "ETag",
            ],
            preflightContinue: false,
            hideOptionsRoute: true,
        });

        await app.register(fastifyCookie);

        await app.register(fastifyJwt, {
            secret: {
                private: privateKey,
                public: publicKey,
            },
            decoratorName: "auth",
            sign: {
                algorithm: config.security.jwt.algorithm,
            },
            cookie: {
                cookieName: "access_token",
                signed: false,
            },
        });
    },
    { name: "plugins", dependencies: [] },
);
