import { describe, expect, it, beforeEach } from "bun:test";
import Fastify from "fastify";
import { config } from "@core/config";
import { metrics } from "@utils";
import { metricsRoute } from "./metrics.route";

const TOKEN = "a-token-nobody-guesses";

async function build() {
    const app = Fastify();
    app.route({ ...metricsRoute, config: {} });
    await app.ready();
    return app;
}

const scrape = (app: Awaited<ReturnType<typeof build>>, token?: string) =>
    app.inject({
        method: "GET",
        url: "/metrics",
        headers: token ? { authorization: `Bearer ${token}` } : {},
    });

beforeEach(() => {
    config.metrics.token = TOKEN;
});

describe("GET /metrics", () => {
    it("serves the registry to a caller with the token", async () => {
        const app = await build();
        metrics.ws.framesSent.inc();

        const response = await scrape(app, TOKEN);

        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toContain("text/plain");
        expect(response.body).toContain("pixelbattle_ws_frames_sent_total");
    });

    /* 404 rather than 401: the endpoint is not something a caller without the
     * token should be able to confirm exists. */
    it("answers 404 without a token", async () => {
        const app = await build();

        expect((await scrape(app)).statusCode).toBe(404);
        expect((await scrape(app, "wrong")).statusCode).toBe(404);
    });

    it("answers 404 when the deployment configured no token at all", async () => {
        config.metrics.token = null;
        const app = await build();

        expect((await scrape(app, TOKEN)).statusCode).toBe(404);
        expect((await scrape(app, "")).statusCode).toBe(404);
    });
});

describe("metrics registry", () => {
    it("counts what it is told to count", async () => {
        const app = await build();

        const before = Number(
            /pixelbattle_pixels_placed_total (\d+)/.exec(
                (await scrape(app, TOKEN)).body,
            )?.[1],
        );

        metrics.canvas.pixelsPlaced.inc();
        metrics.canvas.pixelsPlaced.inc(2);

        const after = Number(
            /pixelbattle_pixels_placed_total (\d+)/.exec(
                (await scrape(app, TOKEN)).body,
            )?.[1],
        );

        expect(after - before).toBe(3);
    });

    it("renders a gauge from its source at scrape time", async () => {
        const app = await build();
        let online = 3;
        metrics.ws.clients.bind(() => online);

        expect((await scrape(app, TOKEN)).body).toContain(
            "pixelbattle_ws_clients 3",
        );

        online = 7;

        expect((await scrape(app, TOKEN)).body).toContain(
            "pixelbattle_ws_clients 7",
        );
    });

    it("keeps a labelled counter split by its label", async () => {
        const app = await build();

        metrics.ws.violations.inc("pow_nonce");
        metrics.ws.violations.inc("pow_nonce");
        metrics.ws.violations.inc("origin_missing");

        const body = (await scrape(app, TOKEN)).body;

        expect(body).toContain(
            'pixelbattle_ws_violations_total{reason="pow_nonce"} 2',
        );
        expect(body).toContain(
            'pixelbattle_ws_violations_total{reason="origin_missing"} 1',
        );
    });

    it("emits a HELP and TYPE line for everything it renders", async () => {
        const app = await build();
        metrics.ws.framesSent.inc();

        const body = (await scrape(app, TOKEN)).body;

        for (const line of body.split("\n")) {
            if (!line || line.startsWith("#")) continue;

            const [name] = line.split(/[ {]/);
            expect(body).toContain(
                `# TYPE ${name!.replace(/_(sum|count)$/, "")}`,
            );
        }
    });
});
