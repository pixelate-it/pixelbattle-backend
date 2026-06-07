export interface MongoSession {
    _id: bigint;
    token: string;
    userId: bigint;
    ua: string | null;
    ip: string | null;
    lastUsed: Date;
    createdAt: Date;
}
