import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { join } from "path";
import fastifyHelmet from "@fastify/helmet";
import fastifyCookie from "@fastify/cookie";
import fastifyCors from "@fastify/cors";
import fastifyJwt from "@fastify/jwt";
import fastifyRateLimit from "@fastify/rate-limit";
import { getIpAddress } from "@utils";
import { RateLimitError } from "@core/errors/api";
import { config } from "@core/config";

declare module "@fastify/jwt" {
    interface FastifyJWT {
        payload: {
            sub: string;
            sid: string;
        };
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

        await app.register(fastifyRateLimit, {
            keyGenerator: (request) => getIpAddress(request),
            hook: "preParsing",
            global: true,
            errorResponseBuilder(req, context) {
                return new RateLimitError(context.after);
            },
        });
    },
    { name: "plugins", dependencies: [] },
);
