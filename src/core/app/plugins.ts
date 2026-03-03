import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { join } from "path";
import fastifyCors from "@fastify/cors";
import fastifyFormbody from "@fastify/formbody";
import fastifyJwt from "@fastify/jwt";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyCookie from "@fastify/cookie";
import { getIpAddress } from "@utils";
import { RateLimitError } from "@core/errors/api";
import { config } from "@core/config";

export const plugins = fp(
    async function plugins(app: FastifyInstance) {
        await app.register(fastifyCors, {
            origin: config.frontend.origin,
            credentials: true,
            methods: ["GET", "PUT", "POST", "PATCH", "OPTIONS"],
            allowedHeaders: ["Content-Type", "Authorization"],
            preflightContinue: false,
            hideOptionsRoute: true,
            hook: "preValidation"
        });

        await app.register(fastifyFormbody);

        await app.register(fastifyJwt, {
            secret: {
                private: await Bun.file(
                    join(process.cwd(), config.jwt.privateKey)
                ).text(),
                public: await Bun.file(
                    join(process.cwd(), config.jwt.publicKey)
                ).text()
            },
            decoratorName: "token",
            sign: {
                algorithm: config.jwt.algorithm
            },
            cookie: {
                cookieName: "access_token",
                signed: false
            }
        });

        await app.register(fastifyRateLimit, {
            keyGenerator: (request) => getIpAddress(request),
            hook: "preParsing",
            global: true,
            errorResponseBuilder(_req, context) {
                return new RateLimitError(context.after);
            }
        });

        await app.register(fastifyCookie);
    },
    { name: "plugins", dependencies: [] }
);
