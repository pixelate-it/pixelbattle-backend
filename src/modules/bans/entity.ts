export interface MongoBan {
    _id: bigint;
    moderator: bigint;
    player: bigint;
    reason: string | null;
    until: Date | null;
    revokedAt?: Date;
    revokedBy?: bigint | null;
}
