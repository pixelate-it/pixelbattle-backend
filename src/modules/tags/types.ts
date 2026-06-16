import type { MongoTag } from "./entity";

export type TagFilter = Partial<Pick<MongoTag, "_id" | "name">>;
