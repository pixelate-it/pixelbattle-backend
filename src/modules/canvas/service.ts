import sharp, { type Channels } from "sharp";
import type { PixelUpdate, Point } from "./types";
import type { CanvasRepository } from "./repository";
import type { MongoPixel } from "./entity";
import { translate } from "@utils";
import { config } from "@core/config";

export class CanvasService {
    private changes: Set<number> = new Set();
    private isSyncing = false;
    public pixels: Map<number, Omit<MongoPixel, "color">>;
    public colors: Uint8ClampedArray;
    public syncInterval?: Timer;
    public buildInterval?: Timer;
    public cachedImage: Buffer | null = null;

    private constructor(
        private repository: CanvasRepository,
        public readonly width: number,
        public readonly height: number,
        public readonly bitPP = 3
    ) {
        this.colors = new Uint8ClampedArray(width * height * bitPP);
        this.pixels = new Map();
    }

    static async create(
        repository: CanvasRepository,
        width: number,
        height: number,
        bitPP = 3
    ) {
        const service = new CanvasService(repository, width, height, bitPP);
        await service.init();

        service.syncInterval = setInterval(
            () => service.sync(),
            config.syncTime
        );

        return service;
    }

    public async init() {
        let pixels = await this.repository.fetch();

        if (!pixels.length) {
            pixels = Array.from(
                { length: this.width * this.height },
                (_, index) => ({
                    _id: index,
                    author: null,
                    tag: null,
                    color: 0xffffff
                })
            );

            await this.repository.collection.insertMany(pixels);
        }

        if (pixels.length !== this.width * this.height) {
            throw new Error(
                `Canvas size mismatch. Expected ${this.width * this.height} pixels, got ${this.pixels.size}`
            );
        }

        pixels.forEach(({ color, ...pixel }, index) => {
            const [R, G, B] = translate.number(color);
            const from = index * this.bitPP;

            this.colors[from] = R;
            this.colors[from + 1] = G;
            this.colors[from + 2] = B;
            this.pixels.set(index, pixel);
        });

        await this.buildImage();
        this.buildInterval = setInterval(() => this.buildImage(), 1000);

        return this.pixels;
    }

    public async buildImage() {
        this.cachedImage = await sharp(this.colors, {
            raw: {
                width: this.width,
                height: this.height,
                channels: this.bitPP as Channels
            }
        })
            .withExif({
                IFD0: {
                    Copyright: "Pixelate It!",
                    Software:
                        "https://github.com/pixelate-it/pixelbattle-backend"
                }
            })
            .toFormat("png", { compressionLevel: 9, adaptiveFiltering: false })
            .toBuffer();
    }

    public async sync() {
        if (this.isSyncing || !this.changes.size) return;
        this.isSyncing = true;

        const snapshot = new Set(this.changes);
        this.changes.clear();

        try {
            const updates = [];
            for (const pixelId of snapshot) {
                updates.push({
                    _id: pixelId,
                    ...this.getPixelUpdate(pixelId)
                });
            }
            if (updates.length > 0) {
                await this.repository.bulkUpdate(updates);
            }
        } finally {
            this.isSyncing = false;
        }
    }

    private getPixelUpdate(point: number): PixelUpdate {
        const pixel = this.getPixel(point)!;

        return {
            author: pixel.author,
            tag: pixel.tag,
            color: this.getColor(point)
        };
    }

    public setPixel(pixel: MongoPixel) {
        const { color, ...data } = pixel;

        this.setColor(data._id, color);
        this.pixels.set(pixel._id, data);
        this.changes.add(pixel._id);
    }

    public getPixel(point: number) {
        return this.pixels.get(point);
    }

    public setColor(point: number, color: number) {
        const index = this.startIndex(point);
        const [R, G, B] = translate.number(color);

        this.colors[index] = R;
        this.colors[index + 1] = G;
        this.colors[index + 2] = B;
    }

    public getColor(point: number) {
        const index = this.startIndex(point);
        return translate.RGB(this.colors.slice(index, index + this.bitPP));
    }

    public startPoint({ x, y }: Point) {
        return x + y * this.width;
    }

    public startPointXY(point: number) {
        return {
            x: point % this.width,
            y: Math.floor(point / this.width)
        } as Point;
    }

    private startIndex(point: number) {
        return point * this.bitPP;
    }
}
