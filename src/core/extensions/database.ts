import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import fastifyMongodb from "@fastify/mongodb";
import type { Collection } from "mongodb";
import { config } from "../config";

import type { MongoSession } from "@modules/auth";
import type { MongoBan } from "@modules/bans";
import type { MongoGame } from "@modules/game";
import type { MongoTag } from "@modules/tags";
import type { MongoPixel } from "@modules/canvas";
import type { MongoUser } from "@modules/users";

type DatabaseCollections = {
    bans: Collection<MongoBan>;
    games: Collection<MongoGame>;
    tags: Collection<MongoTag>;
    pixels: Collection<MongoPixel>;
    users: Collection<MongoUser>;
    sessions: Collection<MongoSession>;
};

declare module "fastify" {
    interface FastifyInstance {
        database: DatabaseCollections;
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

        const collections: DatabaseCollections = {
            bans: database.collection("bans"),
            games: database.collection("games"),
            tags: database.collection("tags"),
            pixels: database.collection("pixels"),
            users: database.collection("users"),
            sessions: database.collection("sessions")
        };
        app.decorate("database", collections);

        await Promise.all([
            collections.bans.createIndexes([
                { key: { player: 1 } },
                { key: { createdAt: -1 } }
            ]),

            collections.sessions.createIndexes([
                { key: { token: 1 }, unique: true },
                { key: { userId: 1 } },
                { key: { lastUsed: 1 }, expireAfterSeconds: 60 * 60 * 24 * 30 }
            ]),

            collections.tags.createIndex({ name: 1 }, { unique: true }),

            collections.users.createIndexes([
                { key: { tag: 1 } },
                { key: { email: 1 }, unique: true },
                { key: { username: 1 }, unique: true }
            ])
        ]);
    },
    { name: "database", dependencies: [] }
);
