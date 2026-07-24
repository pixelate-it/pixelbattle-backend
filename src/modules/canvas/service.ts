import sharp, { type Channels } from "sharp";
import type { Pixel, PixelMeta, Point } from "./types";
import { translate } from "@utils";
import { config } from "@core/config";
import type { RecordingService } from "./record";

export class CanvasService {
    private changes: Set<number> = new Set();
    public pixels: Map<number, PixelMeta>;
    public colors: Uint8ClampedArray;
    public syncInterval?: Timer;
    public buildInterval?: Timer;
    public cachedImage: Buffer | null = null;
    public recording?: RecordingService;

    private constructor(
        public readonly width: number,
        public readonly height: number,
        public readonly bitPP = 3,
    ) {
        this.colors = new Uint8ClampedArray(width * height * bitPP);
        this.pixels = new Map();
    }

    static async create(width: number, height: number, bitPP = 3) {
        const service = new CanvasService(width, height, bitPP);
        await service.init();
        service.syncInterval = setInterval(
            () => service.sync(),
            config.syncTime,
        );
        return service;
    }

    public async init() {
        const size = this.width * this.height;

        for (let i = 0; i < size; i++) {
            const from = i * this.bitPP;
            this.colors[from] = 255;
            this.colors[from + 1] = 255;
            this.colors[from + 2] = 255;
            this.pixels.set(i, { id: i, author: null, tag: null });
        }

        await this.buildImage();
        this.buildInterval = setInterval(() => this.buildImage(), 1000);
    }

    public async buildImage() {
        this.cachedImage = await sharp(this.colors, {
            raw: {
                width: this.width,
                height: this.height,
                channels: this.bitPP as Channels,
            },
        })
            .withExif({
                IFD0: {
                    Copyright: "Pixelate It!",
                    Software:
                        "https://github.com/pixelate-it/pixelbattle-backend",
                },
            })
            .toFormat("png", { compressionLevel: 9, adaptiveFiltering: false })
            .toBuffer();
    }

    public async buildRegion(
        startX: number,
        startY: number,
        endX: number,
        endY: number,
    ): Promise<Buffer> {
        const regionWidth = endX - startX;
        const regionHeight = endY - startY;

        const regionColors = new Uint8ClampedArray(
            regionWidth * regionHeight * this.bitPP,
        );
        for (let y = 0; y < regionHeight; y++) {
            const srcOffset = ((startY + y) * this.width + startX) * this.bitPP;
            const dstOffset = y * regionWidth * this.bitPP;
            regionColors.set(
                this.colors.subarray(
                    srcOffset,
                    srcOffset + regionWidth * this.bitPP,
                ),
                dstOffset,
            );
        }

        return sharp(regionColors, {
            raw: {
                width: regionWidth,
                height: regionHeight,
                channels: this.bitPP as Channels,
            },
        })
            .toFormat("png", { compressionLevel: 9 })
            .toBuffer();
    }

    public async sync() {
        if (!this.changes.size) return;

        const snapshot = new Set(this.changes);
        this.changes.clear();

        await this.recording?.writeDelta(snapshot);
    }

    public setPixel(pixel: Pixel) {
        const { color, ...data } = pixel;

        this.setColor(data.id, color);
        this.pixels.set(pixel.id, data);
        this.changes.add(pixel.id);
    }

    public fillRegion(
        startX: number,
        startY: number,
        endX: number,
        endY: number,
        color: number,
        author: bigint | null,
        tag: bigint | null,
    ) {
        for (let y = startY; y < endY; y++) {
            for (let x = startX; x < endX; x++) {
                this.setPixel({
                    id: this.startPoint({ x, y }),
                    color,
                    author,
                    tag,
                });
            }
        }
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
            y: Math.floor(point / this.width),
        } as Point;
    }

    private startIndex(point: number) {
        return point * this.bitPP;
    }
}
