import { AuthHelper } from "./base.helper";
import type { GithubUser } from "@types";

export class GithubAuthHelper extends AuthHelper<GithubUser> {
    protected readonly userInfoUrl = "https://api.github.com/user";

    protected username(user: GithubUser): string {
        return user.name || user.login;
    }
}
