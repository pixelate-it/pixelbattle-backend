import { describe, expect, test } from "bun:test";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "@core/config";
import { Snowflake } from "@shared";
import { NotAuthorizedError } from "./errors";
import type { MongoSession } from "./entity";
import { refreshToken } from "./routes/refresh.route";

const DAY = 24 * 60 * 60 * 1000;

/**
 * A session whose id was minted `ageMs` ago, as a login then would have.
 *
 * A fresh generator each time: one that has already minted a later id pins
 * an earlier clock to that id's timestamp, which is its guard against a clock
 * stepping backwards and would date every session here the same.
 */
function sessionAged(ageMs: number): MongoSession {
    const realNow = Date.now;
    Date.now = () => realNow() - ageMs;
    try {
        return {
            id: BigInt(new Snowflake(1).generate()),
            token: "hashed",
            userId: 7n,
            ua: null,
            ip: null,
            lastUsed: new Date(),
        };
    } finally {
        Date.now = realNow;
    }
}

/** Runs the refresh handler against one session, recording what it did. */
async function refresh(session: MongoSession) {
    const deleted: bigint[] = [];
    const cookies: string[] = [];

    const request = {
        cookies: { refresh_token: "the-token" },
        headers: {},
        log: { warn() {}, info() {} },
        server: {
            repository: {
                sessions: {
                    findByToken: async () => session,
                    updateActivity: async () => session,
                    deleteOne: async ({ id }: { id: bigint }) => {
                        deleted.push(id);
                        return session;
                    },
                },
            },
            jwt: { sign: () => "access" },
        },
    };

    const reply = {
        cookie(name: string) {
            cookies.push(name);
            return reply;
        },
        code() {
            return reply;
        },
        send() {
            return reply;
        },
    };

    const outcome = await (
        refreshToken.handler as unknown as (
            request: FastifyRequest,
            reply: FastifyReply,
        ) => Promise<unknown>
    )(request as never, reply as never).then(
        () => null,
        (err: unknown) => err,
    );

    return { outcome, deleted, cookies };
}

describe("POST /auth/refresh", () => {
    test("refreshes a session younger than the ceiling", async () => {
        const { outcome, deleted, cookies } = await refresh(
            sessionAged(30 * DAY),
        );

        expect(outcome).toBeNull();
        expect(deleted).toEqual([]);
        expect(cookies).toEqual(["access_token", "refresh_token"]);
    });

    /* Regression: the cookie's 30 days and the sweep both measured idle time
     * and restarted on every refresh, so a session in use - or a leaked copy
     * of its token in use - never ended at all. */
    test("refuses and deletes a session older than the ceiling, however active", async () => {
        const session = sessionAged(config.security.jwt.sessionMaxAgeMs + DAY);
        const { outcome, deleted, cookies } = await refresh(session);

        expect(outcome).toBeInstanceOf(NotAuthorizedError);
        expect(deleted).toEqual([session.id]);
        expect(cookies).toEqual([]);
    });
});
