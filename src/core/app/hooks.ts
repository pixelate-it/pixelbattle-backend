import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

function normalize(payload: any): any {
    if (payload === null || typeof payload !== "object") {
        return payload;
    }

    if (Array.isArray(payload)) {
        for (let i = 0; i < payload.length; i++) {
            payload[i] = normalize(payload[i]);
        }

        return payload;
    }

    if (payload instanceof Date) {
        return payload.getTime();
    }

    if ("_id" in payload) {
        const target: any = { id: payload._id };

        delete payload._id;

        payload = Object.assign(target, payload);
    }

    for (const key in payload) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) {
            payload[key] = normalize(payload[key]);
        }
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
