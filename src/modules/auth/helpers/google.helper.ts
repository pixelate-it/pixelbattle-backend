import { NotVerifiedEmailError } from "../errors";
import { AuthHelper } from "./base.helper";
import type { GoogleUser } from "@types";

export class GoogleAuthHelper extends AuthHelper<GoogleUser> {
    protected readonly userInfoUrl =
        "https://www.googleapis.com/oauth2/v2/userinfo";

    protected username(user: GoogleUser): string {
        if (!user.email || !user.verified_email)
            throw new NotVerifiedEmailError();
        return user.name?.split(" ")[0] || user.email.split("@")[0] || "user";
    }
}
