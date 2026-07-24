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
    _id: bigint;
    username: string;
    tag: bigint | null;
    role: UserRole;
    badges: number;
    avatar: string | null;
    banned: bigint | null;
    connections: UserAuth;
}
