export interface MongoSession {
    _id: bigint;
    token: string;
    userId: bigint;
    ua: string | null;
    ip: string | null;

    /**
     * Last request that presented this session. Drives the TTL index, and is
     * the only time on the document that isn't `createdAt(_id)`.
     */
    lastUsed: Date;
}
