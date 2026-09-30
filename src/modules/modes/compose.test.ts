import { describe, expect, test } from "bun:test";
import { ErrorCode } from "@proto";
import { WebSocketError } from "@core/errors";
import { MAX_COOLDOWN, MIN_COOLDOWN } from "@modules/game/entity";
import { composePlacement } from "./compose";
import type { BoundMode, GameMode, Placement } from "./types";

class TestError extends WebSocketError {
    public statusCode = ErrorCode.ERROR_CODE_UNSPECIFIED;
    constructor(public readonly tag: string) {
        super();
    }
}

const placement = {
    x: 7,
    y: 0,
    color: 0x112233,
    user: {},
} as unknown as Placement;

/** A mode with only the slots the test cares about. Everything else neutral. */
function mode(def: Partial<GameMode<unknown>>): BoundMode {
    return {
        def: { id: "palette", traits: [], ...def } as GameMode<unknown>,
        ctx: {
            config: {},
            game: {},
            canvas: { contains: () => true },
            log: { error: () => {}, warn: () => {} },
        } as unknown as BoundMode["ctx"],
    };
}

const BASE = 15000;

describe("composePlacement", () => {
    test("a season without modes is the placement untouched", () => {
        const result = composePlacement([], BASE, placement);

        expect(result).toEqual({
            color: placement.color,
            extra: [],
            cooldown: BASE,
        });
    });

    /* The property the whole design rests on: a mode that implements nothing
     * is the identity, so "one mode" needs no special case anywhere. */
    test("a mode with no slots changes nothing", () => {
        const result = composePlacement([mode({})], BASE, placement);

        expect(result.color).toBe(placement.color);
        expect(result.extra).toEqual([]);
        expect(result.cooldown).toBe(BASE);
    });

    test("cooldown factors multiply and penalties add", () => {
        const modes = [
            mode({ cooldownFactor: () => 0.5 }),
            mode({ cooldownFactor: () => 1.4, cooldownPenalty: () => 250 }),
        ];

        expect(composePlacement(modes, BASE, placement).cooldown).toBe(
            BASE * 0.7 + 250,
        );
    });

    /* Multiplication is commutative and so is addition, which is exactly why
     * the cooldown is expressed that way: whichever order the registry happens
     * to declare two modes in, a season plays the same. */
    test("the cooldown does not depend on the order of the modes", () => {
        const a = mode({ cooldownFactor: () => 0.5 });
        const b = mode({
            cooldownFactor: () => 1.4,
            cooldownPenalty: () => 90,
        });

        expect(composePlacement([a, b], BASE, placement).cooldown).toBe(
            composePlacement([b, a], BASE, placement).cooldown,
        );
    });

    test("the cooldown is held to the range an admin is held to", () => {
        const floor = [
            mode({ cooldownFactor: () => 0.001 }),
            mode({ cooldownFactor: () => 0.001 }),
        ];
        expect(composePlacement(floor, BASE, placement).cooldown).toBe(
            MIN_COOLDOWN,
        );

        const ceiling = [mode({ cooldownPenalty: () => 10_000_000 })];
        expect(composePlacement(ceiling, BASE, placement).cooldown).toBe(
            MAX_COOLDOWN,
        );
    });

    /* Regression: only the modes branch clamped. A defaulted cooldown is not
     * checked by any schema - `GAME_DEFAULT_COOLDOWN=1_000` parses as 1 - and
     * a season with no modes then ran on it as given. */
    test("the range holds without modes too", () => {
        expect(composePlacement([], 1, placement).cooldown).toBe(MIN_COOLDOWN);
        expect(composePlacement([], 10_000_000, placement).cooldown).toBe(
            MAX_COOLDOWN,
        );
    });

    // Closed: a NaN deadline is never later than now, so it meant no cooldown.
    test("a cooldown that is not a number is the longest, not none", () => {
        expect(composePlacement([], NaN, placement).cooldown).toBe(
            MAX_COOLDOWN,
        );
    });

    /* Colour filters compose by function composition, which is *not*
     * commutative - pinned here so that the day it matters it is a decision
     * somebody made and not an accident of declaration order. */
    test("colour filters chain in order, and the order shows", () => {
        const double = mode({ filterColor: (_ctx, color) => color * 2 });
        const inc = mode({ filterColor: (_ctx, color) => color + 1 });

        const p = { ...placement, color: 4 };

        expect(composePlacement([double, inc], BASE, p).color).toBe(9);
        expect(composePlacement([inc, double], BASE, p).color).toBe(10);
    });

    test("a veto throws and stops the chain", () => {
        const veto = mode({
            vetoPlacement: () => ({ error: new TestError("first") }),
        });
        const later = mode({
            vetoPlacement: () => ({ error: new TestError("second") }),
            filterColor: () => 0xffffff,
        });

        expect(() => composePlacement([veto, later], BASE, placement)).toThrow(
            TestError,
        );

        try {
            composePlacement([veto, later], BASE, placement);
        } catch (err) {
            expect((err as TestError).tag).toBe("first");
        }
    });

    /* A veto judges what the player did, not what another mode turned it into
     * - so no transformation may run before every veto has had its say. */
    test("vetoes see the player's own colour, not a filtered one", () => {
        const seen: number[] = [];

        const filter = mode({ filterColor: () => 0x000000 });
        const watcher = mode({
            vetoPlacement: (_ctx, p) => {
                seen.push(p.color);
                return null;
            },
        });

        composePlacement([filter, watcher], BASE, placement);

        expect(seen).toEqual([placement.color]);
    });

    /**
     * The regression that makes `expandPlacement` safe to combine with
     * anything that restricts colours: a mode which mirrors a placement must
     * not be a way to smuggle a colour past the palette.
     */
    test("extra pixels go through the colour filters too", () => {
        const mirror = mode({
            expandPlacement: (_ctx, p) => [
                { x: p.x + 100, y: p.y, color: 0xabcdef },
            ],
        });
        const clampToBlack = mode({ filterColor: () => 0x000000 });

        const result = composePlacement(
            [mirror, clampToBlack],
            BASE,
            placement,
        );

        expect(result.extra).toEqual([{ x: 107, y: 0, color: 0x000000 }]);
    });

    /**
     * `expandPlacement` names a coordinate with nothing else validating it -
     * unlike the primary pixel, which the caller checks against `contains`
     * before composing at all. Bounds-checking belongs here, against
     * `ctx.canvas`, rather than left to every caller to remember.
     */
    test("an out-of-bounds extra pixel is dropped, not written", () => {
        const rogue = mode({
            expandPlacement: (_ctx, p) => [
                { x: p.x, y: p.y, color: 0x111111 },
                { x: 9999, y: 9999, color: 0x222222 },
            ],
        });
        (
            rogue.ctx as {
                canvas: { contains: (x: number, y: number) => boolean };
            }
        ).canvas = { contains: (x) => x < 1000 };

        const result = composePlacement([rogue], BASE, placement);

        expect(result.extra).toEqual([{ x: 7, y: 0, color: 0x111111 }]);
    });

    /**
     * The canvas collapses a repeated coordinate on its own - `setPixel` writes
     * a coordinate and `changes` is a set - so the recording only ever holds one
     * placement for it, and so does the season-end replay that reads the
     * recording back. Everything that counted list entries instead of
     * coordinates disagreed: `pixelsPlaced` per entry, and `live.record()` per
     * entry, giving the account an extra placement, an extra same-colour run and
     * an extra zero-interval sample in the behaviour accumulators the SPRT
     * judges.
     */
    test("two modes naming one coordinate produce one extra", () => {
        const left = mode({
            id: "decay",
            expandPlacement: () => [{ x: 20, y: 5, color: 0x111111 }],
        });
        const right = mode({
            id: "infection",
            expandPlacement: () => [{ x: 20, y: 5, color: 0x222222 }],
        });

        const result = composePlacement([left, right], BASE, placement);

        // Last writer wins, which is what the canvas would have shown anyway.
        expect(result.extra).toEqual([{ x: 20, y: 5, color: 0x222222 }]);
    });

    test("one mode naming a coordinate twice produces one extra", () => {
        const twice = mode({
            expandPlacement: () => [
                { x: 20, y: 5, color: 0x111111 },
                { x: 20, y: 5, color: 0x222222 },
            ],
        });

        expect(composePlacement([twice], BASE, placement).extra).toEqual([
            { x: 20, y: 5, color: 0x222222 },
        ]);
    });

    /* Kept, deliberately: a mode naming the placement's own coordinate is
     * overriding what the player aimed at, and it has to win the write. Only the
     * *counting* excludes it, in pixel.op.ts, since the placement itself is
     * already counted. */
    test("an extra on the placement's own coordinate is kept", () => {
        const override = mode({
            expandPlacement: (_ctx, p) => [{ x: p.x, y: p.y, color: 0x999999 }],
        });

        expect(composePlacement([override], BASE, placement).extra).toEqual([
            { x: 7, y: 0, color: 0x999999 },
        ]);
    });

    /* The replacing slot exists for modes that swap the mechanic rather than
     * adjust it, so it has to land on top of everything the additive ones
     * arrived at - and be clamped like anything else. */
    test("resolveCooldown runs last, on the folded result", () => {
        const seen: number[] = [];

        const modes = [
            mode({ cooldownFactor: () => 2 }),
            mode({
                resolveCooldown: (_ctx, cooldown) => {
                    seen.push(cooldown);
                    return 5000;
                },
            }),
        ];

        expect(composePlacement(modes, BASE, placement).cooldown).toBe(5000);
        expect(seen).toEqual([BASE * 2]);
    });

    test("resolveCooldown cannot escape the range either", () => {
        const modes = [mode({ resolveCooldown: () => 1 })];

        expect(composePlacement(modes, BASE, placement).cooldown).toBe(
            MIN_COOLDOWN,
        );
    });

    /* A mode's hook is somebody's code, not the server's, and the same rule
     * ModeService.forEach follows for a sweep tick applies here: one mode's
     * bug costs that mode its say for this placement, not the placement
     * itself - which is what every other player's is riding on too. */
    describe("a hook that throws does not cost the placement", () => {
        const buggy = {
            vetoPlacement: mode({
                vetoPlacement: () => {
                    throw new Error("boom");
                },
            }),
            filterColor: mode({
                filterColor: () => {
                    throw new Error("boom");
                },
            }),
            cooldownFactor: mode({
                cooldownFactor: () => {
                    throw new Error("boom");
                },
            }),
            cooldownPenalty: mode({
                cooldownPenalty: () => {
                    throw new Error("boom");
                },
            }),
            expandPlacement: mode({
                expandPlacement: () => {
                    throw new Error("boom");
                },
            }),
            resolveCooldown: mode({
                resolveCooldown: () => {
                    throw new Error("boom");
                },
            }),
        };

        for (const [hook, broken] of Object.entries(buggy)) {
            test(hook, () => {
                const other = mode({ cooldownPenalty: () => 100 });

                const result = composePlacement(
                    [broken, other],
                    BASE,
                    placement,
                );

                expect(result.color).toBe(placement.color);
                expect(result.cooldown).toBe(BASE + 100);
            });
        }

        test("a throwing veto does not block the placement", () => {
            const result = composePlacement(
                [buggy.vetoPlacement],
                BASE,
                placement,
            );

            expect(result.color).toBe(placement.color);
        });
    });
});
