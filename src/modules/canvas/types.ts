import type { MongoPixel } from "./entity";

export interface Point {
    x: number;
    y: number;
}

export type PixelUpdate = Omit<MongoPixel, "_id">;
