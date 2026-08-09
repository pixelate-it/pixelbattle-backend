import { describe, expect, test } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import {
    DuplicateModeError,
    InvalidModeConfigError,
    UnknownModeError,
} from "@core/errors/api";
import { MODES, MODE_ORDER, resolveModeConfigs } from "./registry";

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
