import type { UserRole } from "@modules/users";

export interface RequestCookie {
    next_token?: string;
    next_id?: string;
}

export interface UserRoleOptions {
    minRole: UserRole;
}
