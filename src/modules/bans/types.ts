import type { MongoBan } from "./entity";

export type BanFilter = Partial<Pick<MongoBan, "id" | "moderator" | "player">>;
