import type { FastifyBaseLogger } from "fastify";

declare module "fastify" {
    interface FastifyInstance {
        anticheat: Anticheat | null;
    }
}

/** Staff-only display data. Server extensions may also supply legacy fields. */
export interface FlaggedEntry {
    user: bigint;
    reasons: { key: string; count: number }[];
}

/** Synchronous, in-process hooks. Nothing here may initiate a second replay. */
export interface LiveDetector {
    record(
        author: bigint,
        x: number,
        y: number,
        color: number | null | undefined,
        at: number | null,
        player: boolean,
    ): void;
    resize(window: {
        minX: number;
        minY: number;
        width: number;
        height: number;
    }): void;
    merge(seed: LiveDetector): void;
    flaggedLive(): FlaggedEntry[];
}

export interface SeasonDetector {
    /** Relocate state during the existing copy of occupied cells. */
    resize(area: number): (from: number, to: number) => void;
    record(
        index: number,
        previous: bigint,
        author: bigint,
        x: number,
        y: number,
        color: number | null | undefined,
        at: number | null,
        player: boolean,
    ): void;
    result(user: bigint): Record<string, number | null>;
}

export interface Anticheat {
    penalty(
        id: bigint,
        username: string,
        base: number,
        log: Pick<FastifyBaseLogger, "info">,
    ): number;
    createLive(): LiveDetector;
    createSeason(): SeasonDetector;
    close(): void;
}

interface Extension {
    apiVersion: number;
    createAnticheat(): Anticheat;
}

// Resolve relative to the backend checkout, regardless of the launch directory.
const entry = new URL("../../anticheat/src/index.ts", import.meta.url);

async function importExtension(): Promise<Extension> {
    try {
        return await import(entry.href);
    } catch (error) {
        // Bun resolution errors can contain circular data that pino cannot serialize.
        const reason =
            error instanceof Error ? error.message : "unknown load error";
        throw new Error(
            "Cannot load required pixelbattle-anticheat module: " + reason,
        );
    }
}

export async function loadAnticheat(
    mode: string | undefined,
    requireExplicitMode: boolean,
    load: () => Promise<Extension> = importExtension,
): Promise<Anticheat | null> {
    if (mode === "off" || (mode === undefined && !requireExplicitMode))
        return null;
    if (mode !== "required")
        throw new Error("Set ANTICHEAT_MODE to off or required");

    const extension = await load();
    if (
        extension.apiVersion !== 1 ||
        typeof extension.createAnticheat !== "function"
    )
        throw new Error("Unsupported anticheat API");
    const service = extension.createAnticheat();
    try {
        requireMethods(service, [
            "penalty",
            "createLive",
            "createSeason",
            "close",
        ]);
        requireMethods(service.createLive(), [
            "record",
            "resize",
            "merge",
            "flaggedLive",
        ]);
        requireMethods(service.createSeason(), ["record", "resize", "result"]);
    } catch (error) {
        if (typeof service?.close === "function") service.close();
        throw error;
    }
    return service;
}

function requireMethods<T extends object>(instance: T, methods: (keyof T)[]) {
    for (const key of methods)
        if (typeof instance?.[key] !== "function")
            throw new Error("Missing anticheat method " + String(key));
}
