import type { MongoUser } from "./entity";

export type UserFilter = Partial<Pick<MongoUser, "id" | "username">>;
