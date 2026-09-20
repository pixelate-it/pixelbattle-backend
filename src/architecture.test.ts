import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, sep } from "path";

/**
 * The import rules, held by a test because nothing else here can hold them.
 *
 * There is no linter in this project, and TypeScript cannot express "this file
 * may not import that one". What there is, is `bun test` - and the codebase
 * already leans on it for exactly this kind of rule (see `achievements.test.ts`
 * pinning a bit order). A rule a comment asks for is a rule that drifts.
 *
 * What these enforce is one statable answer to "how do I import this?", which
 * for a long time there was not. The barrels used to re-export routes and
 * plugins, so importing one for a type pulled the whole HTTP layer in behind
 * it - and, because a route imports back out to other modules, closed cycles
 * that had to be broken by reaching past the barrel for a leaf. The working
 * rule became "use a leaf when the barrel breaks", discovered per import, and
 * two thirds of cross-module imports were leaves under it.
 */

const SRC = join(import.meta.dir);
const MODULES = join(SRC, "modules");

function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);

        if (statSync(path).isDirectory()) {
            // Generated, and not ours to hold to any of this.
            if (entry !== "proto") walk(path, out);
        } else if (entry.endsWith(".ts")) out.push(path);
    }

    return out;
}

const files = walk(SRC);

/** Every `@modules/...` specifier in a file, with the module and leaf split. */
function imports(path: string) {
    const source = readFileSync(path, "utf-8");

    return [...source.matchAll(/from "@modules\/([a-z]+)(?:\/([a-z./]+))?"/g)]
        .map((match) => ({ module: match[1]!, leaf: match[2] ?? null }))
        .filter((entry) => entry.module !== owner(path));
}

/** Which module a file belongs to, if any. */
function owner(path: string) {
    if (!path.startsWith(MODULES + "/")) return null;
    return path.slice(MODULES.length + 1).split("/")[0]!;
}

const relative = (path: string) => path.slice(SRC.length + 1);

describe("module boundaries", () => {
    /**
     * The rule, in one line: **a module's barrel is what it offers; a leaf is
     * either an error hierarchy or wiring.**
     *
     * Errors stay out of the barrel because the HTTP and WebSocket ones
     * collide by name - `users` defines a `UserCooldownError` in each - and a
     * throw site wants exactly one of them. Wiring stays out because it is
     * what pulled the world in.
     *
     * `entity` is the one that needs justifying, since the barrel exports it
     * too. It is allowed because an entity is a *shape* and imports nothing,
     * so reaching for one can never close a cycle - which is exactly what two
     * modules that genuinely need each other's data do with it. `game` runs
     * modes and a mode reads the game; they exchange shapes directly and
     * behaviour through the barrel, and the cycle test below is what proves
     * that is enough. The test after this one holds the precondition.
     */
    const ALLOWED_LEAVES = [
        "entity",
        "errors",
        "errors.ws",
        "routes",
        "plugin",
        "operations",
    ];

    test("nothing reaches past a barrel for something the barrel offers", () => {
        const reaching: string[] = [];

        for (const file of files) {
            for (const { module, leaf } of imports(file)) {
                if (leaf === null || ALLOWED_LEAVES.includes(leaf)) continue;

                reaching.push(
                    `${relative(file)} -> @modules/${module}/${leaf}`,
                );
            }
        }

        expect(reaching).toEqual([]);
    });

    /**
     * What makes `entity` safe to import from anywhere: it depends on nothing
     * that could depend back.
     *
     * If this ever fails, the carve-out above stops being earned and the
     * cycle it was hiding is real - fix the entity, not this test.
     */
    test("an entity is a shape, and shapes import no module", () => {
        const impure: string[] = [];

        for (const module of readdirSync(MODULES)) {
            const path = join(MODULES, module, "entity.ts");
            if (!files.includes(path)) continue;

            for (const { module: other, leaf } of imports(path))
                impure.push(
                    `${module}/entity.ts -> @modules/${other}${leaf ? "/" + leaf : ""}`,
                );
        }

        expect(impure).toEqual([]);
    });

    /* Wiring is imported by the one file in core/ that mounts it, and by
     * nothing else. Every module used to export both from its barrel, which is
     * how a type import came to pull in nine route trees. */
    test("routes and plugins are imported only by what mounts them", () => {
        const wiring: Record<string, string> = {
            routes: "core/app/routes.ts",
            plugin: "core/index.ts",
            // The socket dispatch is the one mounting point for an operation.
            operations: "core/websocket/plugin.ts",
        };

        const wrong: string[] = [];

        for (const file of files) {
            for (const { module, leaf } of imports(file)) {
                const mounts = leaf && wiring[leaf];
                if (!mounts || relative(file) === mounts) continue;

                wrong.push(
                    `${relative(file)} -> @modules/${module}/${leaf} (only ${mounts} may)`,
                );
            }
        }

        expect(wrong).toEqual([]);
    });

    test("no barrel re-exports wiring", () => {
        const leaking: string[] = [];

        for (const module of readdirSync(MODULES)) {
            const barrel = join(MODULES, module, "index.ts");

            let source: string;
            try {
                source = readFileSync(barrel, "utf-8");
            } catch {
                /* A module that is only wiring has no surface to name, so it
                 * has no barrel at all - `root` and `moderators`. That is the
                 * rule working, not a gap in it. */
                continue;
            }

            for (const leaf of ["./routes", "./plugin", "./operations"]) {
                if (source.includes(`from "${leaf}"`))
                    leaking.push(`${module}/index.ts exports ${leaf}`);
            }
        }

        expect(leaking).toEqual([]);
    });

    /**
     * The failure the thin barrels are there to make impossible.
     *
     * A cycle between two barrels does not fail the build - it resolves to
     * `undefined` at run time, in whichever file lost the race, and surfaces
     * as a class that is not a constructor somewhere unrelated. The frontend
     * has a comment in `utils/index.ts` about exactly that, pinned by hand.
     */
    test("no module barrel depends on itself, however indirectly", () => {
        const edges = new Map<string, string[]>();

        for (const module of readdirSync(MODULES)) {
            const barrel = join(MODULES, module, "index.ts");

            let source: string;
            try {
                source = readFileSync(barrel, "utf-8");
            } catch {
                continue;
            }

            /* What the barrel pulls in is everything its own exports pull in,
             * so the graph is walked over the files it names rather than over
             * the barrel alone. */
            const reached = new Set<string>();
            const queue = [...source.matchAll(/from "\.\/([a-z./]+)"/g)].map(
                (match) => join(MODULES, module, match[1]!),
            );

            while (queue.length) {
                const at = queue.pop()!;
                const path = [`${at}.ts`, join(at, "index.ts")].find((each) =>
                    files.includes(each),
                );

                if (!path || reached.has(path)) continue;
                reached.add(path);

                const source = readFileSync(path, "utf-8");

                for (const match of source.matchAll(
                    /from "\.\.?\/([a-z./]+)"/g,
                ))
                    queue.push(join(path, "..", match[1]!));

                /* Only a *barrel* import is an edge. Reaching for `entity` or
                 * `errors` evaluates that one file and nothing behind it,
                 * which is precisely why those are the leaves the rule
                 * allows - and why `game` and `modes` can need each other's
                 * data without either pulling the other's world in. */
                for (const { module: other, leaf } of imports(path))
                    if (leaf === null)
                        edges.set(module, [
                            ...(edges.get(module) ?? []),
                            other,
                        ]);
            }
        }

        const cycles: string[] = [];

        for (const start of edges.keys()) {
            const seen = new Set<string>();
            const queue = [...(edges.get(start) ?? [])];

            while (queue.length) {
                const at = queue.pop()!;

                if (at === start) {
                    cycles.push(start);
                    break;
                }
                if (seen.has(at)) continue;
                seen.add(at);
                queue.push(...(edges.get(at) ?? []));
            }
        }

        expect([...new Set(cycles)]).toEqual([]);
    });
});

/**
 * Rate limits are chosen by tier (`@core/rate-limit`), and this is what keeps
 * that true.
 *
 * They used to be a number and a window written into each route, picked one at
 * a time, and a route added later copied whichever neighbour was nearest - or
 * said nothing and silently inherited the plugin's global default, which is
 * also a decision, just one nobody made. Both are held here: every route file
 * names a tier, and nothing but `@core/rate-limit` writes a number.
 */
describe("rate limits", () => {
    /** A route file is `*.route.ts` under a module's `routes/`. */
    const routeFiles = files.filter((file) =>
        /[\\/]modules[\\/][^\\/]+[\\/]routes[\\/].*\.route\.ts$/.test(file),
    );

    test("every route names a tier", () => {
        const unlimited = routeFiles
            .filter(
                (file) =>
                    !readFileSync(file, "utf8").includes("rateLimit: limit("),
            )
            .map(relative);

        expect(unlimited).toEqual([]);
    });

    test("no route spells a limit out by hand", () => {
        const handwritten = files
            .filter((file) => file.includes(`${sep}modules${sep}`))
            .filter((file) => !file.endsWith(".test.ts"))
            .filter((file) =>
                /rateLimit:\s*\{/.test(readFileSync(file, "utf8")),
            )
            .map(relative);

        expect(handwritten).toEqual([]);
    });
});
