import type { Token } from "@fastify/oauth2";
import type { SocialAccount } from "./types";

/* A provider that hangs holds the login request open with it - nothing else
 * bounds a fetch. Well inside what a player will wait on a redirect for. */
export const PROVIDER_TIMEOUT_MS = 5_000;

export abstract class AuthHelper<T extends SocialAccount> {
    protected abstract readonly userInfoUrl: string;
    protected abstract username(user: T): string;
    postLoginAction?(token: Token, userId: string): Promise<void>;

    protected headers(token: Token): Record<string, string> {
        return { Authorization: `Bearer ${token.access_token}` };
    }

    protected account(data: unknown): T {
        return data as T;
    }

    async profile(token: Token) {
        const response = await fetch(this.userInfoUrl, {
            headers: this.headers(token),
            signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        });

        /* A provider answering with an error - GitHub's 403 rate limit, a 5xx
         * - still sends JSON, just not an account. Read as one, its missing id
         * became the string "undefined": a 500 today, and the same external
         * id for every failed login the day anything stops throwing on the
         * missing username. Thrown here, inside the callback's own catch, it
         * is the login error it actually is. */
        if (!response.ok)
            throw new Error(
                `userinfo request failed with status ${response.status}`,
            );

        const user = this.account(await response.json());
        if (user?.id === undefined || user.id === null || user.id === "")
            throw new Error("userinfo response carries no account id");

        return { id: String(user.id), username: this.username(user) };
    }
}
