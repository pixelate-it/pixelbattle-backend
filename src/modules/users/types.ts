import type { MongoUser } from "./entity";

export type UserFilter = Partial<
    Pick<MongoUser, "_id" | "username" | "token" | "email">
>;
