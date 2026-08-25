export interface MongoBan {
    id: bigint;
    moderator: bigint;
    player: bigint;
    reason: string | null;
    until: Date | null;
    revokedAt: Date | null;
    revokedBy: bigint | null;
}
