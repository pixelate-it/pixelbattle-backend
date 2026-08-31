export interface MongoSession {
    id: bigint;
    token: string;
    userId: bigint;
    ua: string | null;
    ip: string | null;

    /**
     * Last request that presented this session. Postgres has no TTL index
     * (see `SessionCleanupService`), so this is what a sweep filters on -
     * still the only time on the row that isn't `createdAt(id)`.
     */
    lastUsed: Date;
}
