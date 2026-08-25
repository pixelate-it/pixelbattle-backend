export enum UserRole {
    User = 0,
    RESERVED_1 = 1,
    RESERVED_2 = 2,
    RESERVED_3 = 3,
    Academy = 4,
    Moderator = 5,
    Admin = 6,
}

export interface AuthInfo {
    visible: boolean;
    username: string;
    id: string;
}

export type UserAuthKey = "discord" | "google" | "twitch" | "github";

export type UserAuth = {
    [key in UserAuthKey]?: AuthInfo;
};

export interface MongoUser {
    id: bigint;
    username: string;
    tag: bigint | null;
    role: UserRole;

    /**
     * A bitfield, like `MongoUserStats.achievements` - a decimal string
     * rather than a number for the same reason: an open, growing set of
     * flags outgrows Number's 53 safe bits long before it outgrows a
     * bigint, and there's no reason to allocate for a number this can't
     * stay one forever.
     */
    badges: string;

    avatar: string | null;
    banned: bigint | null;
}
