import type { Token } from "@fastify/oauth2";
import type { SocialAccount } from "./types";

/* A provider that hangs holds the login request open with it - nothing else
 * bounds a fetch. Well inside what a player will wait on a redirect for. */
export const PROVIDER_TIMEOUT_MS = 5_000;

export abstract class AuthHelper<T extends SocialAccount> {
    protected abstract API_URL: string;
    public userId!: string;

    protected abstract getUserInfoEndpoint(): string;
    protected abstract getAuthHeaders(token: Token): Record<string, string>;

    async getUserInfo(token: Token): Promise<T> {
        const response = await fetch(
            `${this.API_URL}${this.getUserInfoEndpoint()}`,
            {
                method: "GET",
                headers: this.getAuthHeaders(token),
                signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
            },
        );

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

        const data = (await response.json()) as T;

        const id = this.accountId(data);
        if (id === undefined || id === null || id === "")
            throw new Error("userinfo response carries no account id");

        this.userId = String(id);
        return data;
    }

    /** Where the provider's response keeps the account id. */
    protected accountId(data: unknown): unknown {
        return (data as { id?: unknown } | null)?.id;
    }
}
