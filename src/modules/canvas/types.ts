export interface Point {
    x: number;
    y: number;
}

export interface Pixel {
    id: number;
    author: bigint | null;
    tag: bigint | null;
    color: number;
}

export type PixelMeta = Omit<Pixel, "color">;
