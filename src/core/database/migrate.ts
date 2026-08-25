import { promises as fs } from "fs";
import path from "path";
import { Migrator, FileMigrationProvider } from "kysely/migration";
import { config } from "@core/config";
import { createDatabase } from "./connection";

/**
 * Applies every pending migration in `migrations/`, in filename order. Run
 * by hand (`bun run migrate`) against `config.postgres` - there is no
 * boot-time migration step, unlike Mongo's per-repository `init()`, because
 * a schema change should be a reviewed, deliberate act on a database
 * multiple processes share, not something the app does to itself on start.
 */
async function main() {
    const db = createDatabase(config.postgres);

    const migrator = new Migrator({
        db,
        provider: new FileMigrationProvider({
            fs,
            path,
            migrationFolder: path.join(import.meta.dir, "migrations"),
        }),
    });

    const { error, results } = await migrator.migrateToLatest();

    for (const result of results ?? []) {
        const line = `${result.migrationName}: ${result.status}`;
        if (result.status === "Error") console.error(line);
        else console.log(line);
    }

    await db.destroy();

    if (error) {
        console.error(error);
        process.exit(1);
    }
}

main();
