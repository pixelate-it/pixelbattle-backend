import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

function normalize(payload: any): any {
    if (payload === null || payload === undefined) {
        return payload;
    }

    if (Array.isArray(payload)) {
        return payload.map((item) => {
            if (item && typeof item === "object" && "_id" in item) {
                const { _id, ...rest } = item;
                return { id: _id, ...rest };
            }
            return item;
        });
    }

    if (typeof payload === "object" && "_id" in payload) {
        const { _id, ...rest } = payload;
        return { id: _id, ...rest };
    }

    return payload;
}

export const hooks = fp(
    async function hooks(app: FastifyInstance) {
        app.addHook("preSerialization", async (request, response, payload) => {
            return normalize(payload);
        });
    },
    {
        name: "hooks",
        dependencies: []
    }
);
