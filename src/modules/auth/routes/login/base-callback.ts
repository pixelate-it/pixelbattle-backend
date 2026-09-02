import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type UserAuthKey } from "@modules/users";
import { AuthLoginError, NotVerifiedEmailError } from "../../errors";
import { generator, getIpAddress, snowflake } from "@utils";
import { accessTokenParameters, refreshTokenParameters } from "../../constants";
import { config } from "@core/config";

export abstract class BaseOAuthHandler<
    T extends { id: string; email?: string },
> {
    protected request!: FastifyRequest;
    protected server!: FastifyInstance;

    abstract providerName: UserAuthKey;
    abstract authHelper: new () => {
        userId: string;
        getUserInfo(token: any): Promise<T>;
        postLoginAction?(token: any): Promise<void>;
    };

    abstract getOAuthToken: (request: FastifyRequest) => Promise<any>;
    abstract extractUserData: (userInfo: T) => {
        id: string;
        email?: string;
        username: string;
        verified?: boolean;
    };

    handle = async (request: FastifyRequest, response: FastifyReply) => {
        this.request = request;
        this.server = request.server;

        const token = await this.getOAuthToken(request).catch((err) => {
            throw new AuthLoginError();
        });
        if (!token) throw new AuthLoginError();

        const helper = new this.authHelper();
        const userInfo = await helper.getUserInfo(token).catch(() => {
            throw new AuthLoginError();
        });

        this.checkEmailVerification(userInfo);

        const { id, username } = this.extractUserData(userInfo);

        const user = await this.findUser(id);
        const requestedId = user?.id ?? BigInt(snowflake.generate());

        const resolved = await this.updateUser(requestedId, {
            id,
            username,
        });
        // A losing side of a first-login race concedes to whoever actually
        // won (see upsert's ConnectionRace) - sessions/JWTs must follow that
        // winner, not the id this request happened to generate.
        const userId = resolved?.id ?? requestedId;

        const refreshToken = generator.generateToken();
        const sid = snowflake.generate();

        await this.server.repository.sessions.createWithLimit({
            id: sid,
            token: refreshToken,
            userId,
            ip: getIpAddress(request),
            ua: request.headers["user-agent"] || "unknown",
        });

        const accessToken = this.server.jwt.sign(
            { sub: userId.toString(), sid: sid.toString() },
            { expiresIn: "15m" },
        );

        this.server.log.info(
            {
                id: userId.toString(),
                nickname: username,
                method: this.providerName,
                ip: getIpAddress(request),
            },
            "auth.login",
        );

        if (helper.postLoginAction) {
            await helper.postLoginAction(token);
        }

        return response
            .cookie("access_token", accessToken, accessTokenParameters)
            .cookie("refresh_token", refreshToken, refreshTokenParameters)
            .redirect(config.frontend.href);
    };

    private async findUser(id: string) {
        return this.server.repository.users.findByConnection(
            this.providerName,
            id,
        );
    }

    private async updateUser(
        id: bigint,
        data: { id: string; username: string },
    ) {
        return this.server.repository.users.upsert(this.providerName, id, data);
    }

    protected checkEmailVerification = (userInfo: T): void => {
        const email = this.extractUserData(userInfo).email;
        if (!email) {
            throw new NotVerifiedEmailError();
        }
    };
}
