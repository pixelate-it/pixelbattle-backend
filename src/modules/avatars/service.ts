import { mkdir, writeFile } from "fs/promises";
import { createHash } from "crypto";
import { join } from "path";

export class AvatarService {
    private constructor(private readonly dir: string) {}

    static async create(path: string) {
        await mkdir(path, { recursive: true });
        return new AvatarService(path);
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
}
