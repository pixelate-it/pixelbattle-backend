import type { Token } from "@fastify/oauth2";
import { AuthHelper } from "./base.helper";
import type { GoogleUser } from "@types";

export class GoogleAuthHelper extends AuthHelper<GoogleUser> {
    protected API_URL = "https://www.googleapis.com/oauth2/v2";

    protected getUserInfoEndpoint(): string {
        return "/userinfo";
    }

    /* In a header, like every other provider, rather than `?access_token=`
     * on the URL: Bun puts a failed fetch's URL on the error it throws, and
     * the callback logs that error whole - the token went into the log with
     * it. Nothing here overrides `getUserInfo` either, so the base class'
     * status and account-id checks apply to Google too. */
    protected getAuthHeaders(token: Token): Record<string, string> {
        return { Authorization: `Bearer ${token.access_token}` };
    }
}
