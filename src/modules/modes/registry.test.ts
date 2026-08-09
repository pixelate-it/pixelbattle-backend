import { describe, expect, test } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import {
    DuplicateModeError,
    InvalidModeConfigError,
    UnknownModeError,
} from "@core/errors/api";
import {
    checkSeasonSize,
    MODES,
    MODE_ORDER,
    resolveModeConfigs,
} from "./registry";

const colors = [0x000000, 0xffffff];

describe("registry", () => {
    /* The half of the shared-manifest arrangement a type check cannot make on
     * its own: `satisfies` proves every id has an implementation, this proves
     * the ids match and that the order the server applies modes in is the
     * registry's, not the manifests' object order. */
    test("implements exactly the modes it publishes", () => {
        expect(Object.keys(MODES).sort()).toEqual(
            Object.keys(MODE_MANIFESTS).sort(),
        );
        expect(MODE_ORDER).toEqual(Object.keys(MODES) as typeof MODE_ORDER);
    });

    test("every manifest declares an implemented id", () => {
        for (const [id, manifest] of Object.entries(MODE_MANIFESTS)) {
            expect(manifest.id).toBe(id);
        }
    });
});

describe("checkSeasonSize", () => {
    const inflation = (startSide: number) =>
        resolveModeConfigs([{ id: "inflation", config: { startSide } }]);

    /* The origin is a uint32 on the wire, so a canvas can never be cut inside
     * the space its season started in - which makes the season's starting size
     * a hard floor underneath the configured one. Schedule a 100x100 season
     * with startSide 8 and the mode silently ignores three quarters of its
     * range. */
    test("refuses a season that cannot reach the mode's floor", () => {
        expect(checkSeasonSize(inflation(8), 100, 100)).toMatch(
            /has to start at that size/,
        );
    });

    test("accepts one that starts exactly there", () => {
        expect(checkSeasonSize(inflation(8), 8, 8)).toBeNull();
    });

    test("has nothing to say about a season without the mode", () => {
        expect(
            checkSeasonSize(resolveModeConfigs([{ id: "decay" }]), 100, 50),
        ).toBeNull();
    });
});

describe("resolveModeConfigs", () => {
    test("merges a config onto the mode's defaults", () => {
        expect(
            resolveModeConfigs([{ id: "palette", config: { colors } }]),
        ).toEqual([
            {
                id: "palette",
                config: { colors },
                disabledAt: null,
                enabledAt: null,
                trialUntil: null,
            },
        ]);
    });

    test("refuses a mode this build does not know", () => {
        expect(() => resolveModeConfigs([{ id: "gravity" }])).toThrow(
            UnknownModeError,
        );
    });

    test("refuses the same mode twice", () => {
        expect(() =>
            resolveModeConfigs([
                { id: "palette", config: { colors } },
                { id: "palette", config: { colors } },
            ]),
        ).toThrow(DuplicateModeError);
    });

    /* The route schema leaves `config` open on purpose - Fastify's AJV strips
     * unknown properties, so declaring the shape there would silently discard
     * an admin's settings instead of refusing them. This is where they are
     * actually checked. */
    test("holds a config to the mode's own schema", () => {
        expect(() => resolveModeConfigs([{ id: "palette" }])).toThrow(
            InvalidModeConfigError,
        );

        expect(() =>
            resolveModeConfigs([{ id: "palette", config: { colors: [1] } }]),
        ).toThrow(InvalidModeConfigError);

        expect(() =>
            resolveModeConfigs([
                { id: "palette", config: { colors: [0x1000000, 0] } },
            ]),
        ).toThrow(InvalidModeConfigError);

        expect(() =>
            resolveModeConfigs([
                { id: "palette", config: { colors, nonsense: true } },
            ]),
        ).toThrow(InvalidModeConfigError);
    });
});
