import type { FastifyInstance } from "fastify";
import { mkdir, readdir, unlink, writeFile } from "fs/promises";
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

        service.interval = setInterval(() => service.cleanup(), 60 * 60 * 1000);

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
                if (!usedHashes.has(hash)) {
                    await unlink(join(this.dir, subdir.name, file));
                }
            }
        }
    }

    destroy() {
        clearInterval(this.interval);
    }
}
