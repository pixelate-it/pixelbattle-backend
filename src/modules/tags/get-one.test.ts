import { describe, expect, test } from "bun:test";
import { EntityNotFoundError } from "@core/errors/api";
import { TagDisbandedError } from "./errors";
import { getOne } from "./routes/get-one.route";

const TAG = 10n;

/**
 * Drives GET /tags/:id directly.
 *
 * Only `findById` is reached before either early return, so nothing past it
 * needs mocking for the two cases this covers - a live tag would go on to
 * read members, requests and the owner, which is exercised elsewhere.
 */
function makeRequest(
    found: { id: bigint; name: string; disbandedAt: Date | null } | null,
) {
    const request = {
        params: { id: TAG.toString() },
        user: null,
        server: {
            repository: {
                tags: { findById: async () => found },
            },
        },
    };

    const response = { code: () => response, send: () => response };

    return () =>
        (
            getOne.handler as never as (
                req: unknown,
                res: unknown,
            ) => Promise<unknown>
        )(request, response);
}

describe("GET /tags/:id", () => {
    test("404s on an id that never existed", async () => {
        const run = makeRequest(null);

        expect(run()).rejects.toBeInstanceOf(EntityNotFoundError);
    });

    test("answers a disbanded tag distinctly from a missing one", async () => {
        const run = makeRequest({
            id: TAG,
            name: "koti",
            disbandedAt: new Date(),
        });

        expect(run()).rejects.toBeInstanceOf(TagDisbandedError);
    });
});
