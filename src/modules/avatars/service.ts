import type { FastifyInstance } from "fastify";
import { mkdir, readdir, stat, unlink, writeFile } from "fs/promises";
import { createHash } from "crypto";
import { join } from "path";

export class AvatarService {
    private interval?: Timer;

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
        await writeFile(filepath, buffer);

        return hash;
    }

    getPath(hash: string): string {
        return join(this.dir, hash.slice(0, 2), `${hash}.png`);
    }

    private async cleanup() {
        /* Anything written after this point may be an avatar that was saved
         * but not yet attached to its user, so the query below cannot see it
         * yet. Sparing those files costs one extra hour of disk. */
        const startedAt = Date.now();

        const usedHashes = new Set(
            await this.app.repository.users.collection
                .find({ avatar: { $ne: null } })
                .map((u) => u.avatar as string)
                .toArray(),
        );

        const subdirs = await readdir(this.dir, { withFileTypes: true });

        for (const subdir of subdirs) {
            if (!subdir.isDirectory()) continue;
            const files = await readdir(join(this.dir, subdir.name));
            for (const file of files) {
                const hash = file.replace(".png", "");
                if (usedHashes.has(hash)) continue;

                const path = join(this.dir, subdir.name, file);

                /* A missing file is already the outcome we wanted, and a
                 * failed stat must not be read as "old enough to delete". */
                const mtimeMs = await stat(path)
                    .then((stats) => stats.mtimeMs)
                    .catch(() => null);

                if (mtimeMs === null || mtimeMs >= startedAt) continue;

                await unlink(path).catch(() => {});
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
