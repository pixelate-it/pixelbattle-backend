import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import fastifyMongodb from "@fastify/mongodb";
import type { Db } from "mongodb";
import { config } from "../config";

declare module "fastify" {
    interface FastifyInstance {
        database: Db;
    }
}

export const database = fp(
    async function database(app: FastifyInstance) {
        await app.register(fastifyMongodb, {
            url: config.database,
            retryWrites: true,
            readPreference: "primaryPreferred",
            compressors: ["zstd"],
            zlibCompressionLevel: 3,
            writeConcern: { w: "majority" },

            useBigInt64: true
        });

        const database = app.mongo.db;
        if (!database) {
            throw new Error("Can't connect to the database");
        }

        app.decorate("database", database);
    },
    { name: "database", dependencies: [] }
);
