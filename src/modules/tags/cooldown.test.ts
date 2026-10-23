import { describe, expect, test } from "bun:test";
import { config } from "@core/config";
import { TagDisbandCooldownError, TagNameTakenError } from "./errors";
import { UserRole } from "@modules/users";
import { GameStatus } from "@modules/game/entity";
import { post } from "./routes/post.route";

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
    nameTaken = false,
}) {
    let created = false;

    const request = {
        user: { id: 1n, role, tag: null },
        body: { name: "void" },
        server: {
            log: { info() {} },
            // Between seasons, so the transfer window has nothing to say.
            game: { status: GameStatus.Ended },
            repository: {
                tags: {
                    findOwnedBy: async () => null,
                    findByName: async () => (nameTaken ? { id: 3n } : null),
                    lastDisbandedBy: async () => disbandedAt,
                    found: async () => {
                        created = true;
                        return {
                            tag: {
                                id: 2n,
                                name: "void",
                                owner: 1n,
                                creator: 1n,
                                joinMode: 0,
                                color: null,
                                memberCount: 1,
                                disbandedAt: null,
                            },
                            founder: { id: 1n, role, tag: 2n },
                        };
                    },
                },
                users: { invalidate() {} },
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

    test("yields to a name that is taken anyway", async () => {
        /* Both refusals are true here. The cooldown's - "come back in a week" -
         * would send someone off to retry a name that is still someone else's
         * when they get back, which is how this was reported as the cooldown
         * firing on a tag nobody had disbanded. */
        const attempt = makeRequest({
            disbandedAt: new Date(Date.now() - 1000),
            nameTaken: true,
        });

        expect(attempt.run()).rejects.toBeInstanceOf(TagNameTakenError);
        expect(attempt.wasCreated()).toBe(false);
    });

    test("is long enough to make cycling names expensive", async () => {
        // A short window would let one account churn a name every few minutes.
        expect(config.tags.disbandCooldownMs).toBeGreaterThanOrEqual(DAY);
    });
});
