import type { MongoBan } from "./entity";

export type BanFilter = Partial<Pick<MongoBan, "_id" | "moderator" | "player">>;
