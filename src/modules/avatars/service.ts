import type { FastifyInstance } from "fastify";
import {
    mkdir,
    readdir,
    rename,
    stat,
    unlink,
    utimes,
    writeFile,
} from "fs/promises";
import { createHash, randomUUID } from "crypto";
import { join } from "path";
import { SerialQueue } from "@utils";

export class AvatarService {
    private interval?: Timer;

    // See cleanup().
    private static readonly graceMs = 10 * 60 * 1000;

    /** Orders a save's check-and-touch against the cleanup's stat-and-unlink. */
    private readonly files = new SerialQueue();

    private constructor(
        private readonly app: FastifyInstance,
        private readonly dir: string,
    ) {}

    static async create(app: FastifyInstance, path: string) {
        await mkdir(path, { recursive: true });
        const service = new AvatarService(app, path);

        /* cleanup() can reject on its own - a file that vanishes between
         * readdir and unlink is an ENOENT - and an unhandled rejection is
         * fatal under Bun. */
        service.interval = setInterval(
            () =>
                void service
                    .cleanup()
                    .catch((err) =>
                        app.log.error({ err }, "avatars.cleanup_failed"),
                    ),
            60 * 60 * 1000,
        );

        return service;
    }

    async save(buffer: Buffer): Promise<string> {
        const hash = createHash("sha256").update(buffer).digest("hex");
        const subdir = join(this.dir, hash.slice(0, 2));
        const filepath = join(subdir, `${hash}.png`);

        await mkdir(subdir, { recursive: true });

        return this.files.run(() => this.place(filepath, hash, buffer));
    }

    private async place(
        filepath: string,
        hash: string,
        buffer: Buffer,
    ): Promise<string> {
        /* Already there - the same canvas region cropped by somebody else, or
         * by the same player again. Rewriting it in place truncated a file
         * that is being served as immutable for a year, and a request landing
         * inside the rewrite could be cached empty. Touched instead, so the
         * cleanup's grace period counts from this save.
         *
         * Only when it is whole, though: a file the old in-place write left
         * cut short by a crash has the right name and the wrong bytes, and
         * trusting the name alone would keep it that way for good. */
        const existing = await stat(filepath).catch(() => null);
        const now = new Date();
        if (
            existing?.size === buffer.length &&
            // Gone since the stat (the cleanup) - written afresh below.
            (await utimes(filepath, now, now).then(
                () => true,
                () => false,
            ))
        )
            return hash;

        /* Written aside and renamed in, so the path only ever names a complete
         * file. Same directory, so the rename cannot cross a filesystem. A
         * random suffix, not the time: two saves of the same crop in one
         * millisecond (a double submit) shared a temporary path, and the
         * second rename found it already gone. */
        const temporary = `${filepath}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, buffer);
            await rename(temporary, filepath);
        } catch (err) {
            await unlink(temporary).catch(() => {});
            throw err;
        }

        return hash;
    }

    getPath(hash: string): string {
        return join(this.dir, hash.slice(0, 2), `${hash}.png`);
    }

    private async cleanup() {
        /* Anything this young may be an avatar that was saved but not yet
         * attached to its user, so the query below cannot see it yet. This
         * used to be "written after the sweep started", which missed a file
         * saved a moment *before* it whose user row was written after the
         * query below ran: unlinked, and the profile pointed at a 404 that a
         * CDN then kept for a year. Sparing those files costs a little disk. */
        const startedAt = Date.now() - AvatarService.graceMs;

        const usedHashes = new Set(
            await this.app.repository.users.listAvatarHashes(),
        );

        const subdirs = await readdir(this.dir, { withFileTypes: true });

        for (const subdir of subdirs) {
            if (!subdir.isDirectory()) continue;
            const files = await readdir(join(this.dir, subdir.name));
            for (const file of files) {
                const hash = file.replace(".png", "");
                if (usedHashes.has(hash)) continue;

                const path = join(this.dir, subdir.name, file);

                /* The stat and the unlink as one turn of `files`, which a
                 * save's own check-and-touch also takes. Apart, a save could
                 * land between them: it saw the file, touched it and returned
                 * its hash, and the unlink then removed it on the strength of
                 * the mtime read before the touch - a profile pointing at a
                 * 404 a CDN keeps for a year. */
                await this.files.run(async () => {
                    /* A missing file is already the outcome we wanted, and a
                     * failed stat must not be read as "old enough to delete". */
                    const mtimeMs = await stat(path)
                        .then((stats) => stats.mtimeMs)
                        .catch(() => null);

                    if (mtimeMs === null || mtimeMs >= startedAt) return;

                    await unlink(path).catch(() => {});
                });
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
