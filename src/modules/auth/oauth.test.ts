import { afterEach, describe, expect, test, spyOn } from "bun:test";
import Fastify from "fastify";
import fp from "fastify-plugin";
import cookie from "@fastify/cookie";
import { config, discordGuild } from "@core/config";
import { oauth2 } from "./plugin";
import { authRoutes } from "./routes";
import { providers } from "./registration";
import { NotVerifiedEmailError } from "./errors";
import { OAUTH_PROVIDERS } from "./providers";

const original = structuredClone(config.oauth2);
const originalGuild = config.discord.guild;

afterEach(() => {
    Object.assign(config.oauth2, structuredClone(original));
    config.discord.guild = originalGuild;
});

async function buildApp() {
    for (const name of OAUTH_PROVIDERS)
        config.oauth2[name] = { id: name, secret: "test" };
    const app = Fastify();
    app.register(cookie);
    app.register(fp(async () => {}, { name: "repository" }));
    app.register(oauth2);
    app.register(authRoutes, { prefix: "/auth" });
    await app.ready();
    return app;
}

describe("OAuth login", () => {
    test("each provider redirects to its registered callback and handles cancellation", async () => {
        const app = await buildApp();
        try {
            for (const provider of OAUTH_PROVIDERS) {
                const path = `/auth/login/${provider}`;
                const start = await app.inject(path);
                const params = new URL(start.headers.location!).searchParams;
                expect(params.get("client_id")).toBe(provider);
                expect(params.get("redirect_uri")).toBe(
                    new URL(path + "/callback", config.backend).href,
                );
                const cancel = await app.inject(
                    path + "/callback?error=access_denied",
                );
                expect(
                    new URL(cancel.headers.location!).searchParams.get(
                        "login_error",
                    ),
                ).toBe("AuthLogin");
            }
        } finally {
            await app.close();
        }
    });

    for (const [id, token, join] of [
        [undefined, "bot", false],
        ["  ", "bot", false],
        ["123", "", false],
        ["123", "bot", true],
    ] as const) {
        test(`Discord guild=${id} token=${token} join=${join}`, async () => {
            config.discord.guild = discordGuild(id, token);
            const app = await buildApp();
            const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
                (async (_url, init) =>
                    init?.method === "PUT"
                        ? new Response(null, { status: 204 })
                        : Response.json({
                              id: "456",
                              username: "test",
                              email: "test@example.org",
                              verified: true,
                          })) as typeof fetch,
            );
            try {
                const start = await app.inject("/auth/login/discord");
                const scopes = new URL(start.headers.location!).searchParams
                    .get("scope")!
                    .split(" ");
                expect(scopes.sort()).toEqual(
                    join
                        ? ["email", "guilds.join", "identify"]
                        : ["email", "identify"],
                );

                app.discordOauth2.getAccessTokenFromAuthorizationCodeFlow =
                    (async () => ({
                        token: { token_type: "Bearer", access_token: "test" },
                    })) as unknown as typeof app.discordOauth2.getAccessTokenFromAuthorizationCodeFlow;
                Object.assign(app, {
                    repository: {
                        users: {
                            findByConnection: async () => ({ id: 1n }),
                            upsert: async () => ({ id: 1n }),
                        },
                        sessions: { createWithLimit: async () => {} },
                    },
                    jwt: { sign: () => "signed" },
                });
                const login = await app.inject(
                    "/auth/login/discord/callback?code=test",
                );
                expect(login.headers.location).toBe(config.frontend.href);
                expect(fetchMock).toHaveBeenCalledTimes(join ? 2 : 1);
                if (join) {
                    const [url, init] = fetchMock.mock.calls[1]!;
                    expect(url).toBe(
                        "https://discord.com/api/guilds/123/members/456",
                    );
                    expect(init?.method).toBe("PUT");
                    expect(
                        new Headers(init?.headers).get("Authorization"),
                    ).toBe("Bot bot");
                }
            } finally {
                fetchMock.mockRestore();
                await app.close();
            }
        });
    }
});

describe("OAuth profiles", () => {
    const token = {
        access_token: "test",
        token_type: "Bearer",
        expires_in: 60,
        expires_at: new Date(),
    } as const;

    for (const [provider, data, username] of [
        ["github", { id: 123, login: "octo" }, "octo"],
        ["twitch", { data: [{ id: "123", login: "streamer" }] }, "streamer"],
        [
            "google",
            { id: "123", email: "user@example.org", verified_email: true },
            "user",
        ],
    ] as const) {
        test(`normalizes ${provider} profiles`, async () => {
            const request = spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json(data),
            );
            try {
                const helper = new providers[provider].helper();
                expect(await helper.profile(token)).toEqual({
                    id: "123",
                    username,
                });
                expect(
                    new Headers(request.mock.calls[0]![1]?.headers).get(
                        "Authorization",
                    ),
                ).toBe("Bearer test");
            } finally {
                request.mockRestore();
            }
        });
    }

    for (const provider of ["discord", "google"] as const) {
        test(`${provider} still requires a verified email`, async () => {
            const request = spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json({ id: "123", email: "user@example.org" }),
            );
            try {
                await expect(
                    new providers[provider].helper().profile(token),
                ).rejects.toBeInstanceOf(NotVerifiedEmailError);
            } finally {
                request.mockRestore();
            }
        });
    }
});
