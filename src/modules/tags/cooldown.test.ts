import { describe, expect, test } from "bun:test";
import { config } from "@core/config";
import { TagDisbandCooldownError } from "@core/errors/api";
import { UserRole } from "@modules/users/entity";
import { post } from "./routes/post.route";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/**
 * Drives the create route's handler directly.
 *
 * The cooldown is the whole reason `lastDisbandedBy` exists, and it is decided
 * in the handler rather than in a service - so this stands in for the two
 * repository calls it makes and asserts on which one it reached.
 */
function makeRequest({
    role = UserRole.User,
    disbandedAt = null as Date | null,
}) {
    let created = false;

    const request = {
        user: { _id: 1n, role, tag: null },
        body: { name: "void" },
        server: {
            log: { info() {} },
            repository: {
                tags: {
                    findOwnedBy: async () => null,
                    lastDisbandedBy: async () => disbandedAt,
                    create: async () => {
                        created = true;
                        return {
                            _id: 2n,
                            name: "void",
                            owner: 1n,
                            creator: 1n,
                            joinMode: 0,
                            color: null,
                            memberCount: 1,
                            createdAt: new Date(NOW),
                            disbandedAt: null,
                        };
                    },
                },
                users: { updateOne: async () => ({}) },
            },
        },
    };

    const response = { code: () => response, send: () => response };

    return {
        run: () =>
            (
                post.handler as never as (
                    req: unknown,
                    res: unknown,
                ) => Promise<unknown>
            )(request, response),
        wasCreated: () => created,
    };
}

describe("founding a tag after a disband", () => {
    test("is refused inside the cooldown", async () => {
        const justNow = new Date(Date.now() - 1000);
        const attempt = makeRequest({ disbandedAt: justNow });

        expect(attempt.run()).rejects.toBeInstanceOf(TagDisbandCooldownError);
        expect(attempt.wasCreated()).toBe(false);
    });

    test("is allowed once it has elapsed", async () => {
        const longAgo = new Date(
            Date.now() - config.tags.disbandCooldownMs - 1000,
        );

        const attempt = makeRequest({ disbandedAt: longAgo });
        await attempt.run();

        expect(attempt.wasCreated()).toBe(true);
    });

    test("does not apply to someone who never disbanded one", async () => {
        const attempt = makeRequest({ disbandedAt: null });
        await attempt.run();

        expect(attempt.wasCreated()).toBe(true);
    });

    test("exempts staff, who clean these up", async () => {
        /* The cooldown exists to slow name-cycling, not to get in the way of
         * the people handling the abuse. */
        const attempt = makeRequest({
            role: UserRole.Moderator,
            disbandedAt: new Date(Date.now() - 1000),
        });

        await attempt.run();

        expect(attempt.wasCreated()).toBe(true);
    });

    test("is long enough to make cycling names expensive", async () => {
        // A short window would let one account churn a name every few minutes.
        expect(config.tags.disbandCooldownMs).toBeGreaterThanOrEqual(DAY);
    });
});
