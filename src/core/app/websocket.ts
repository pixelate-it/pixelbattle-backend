import fp from "fastify-plugin";
import fastifyWebsocket from "@fastify/websocket";

export const websocket = fp(
    async function websocket(app) {
        await app.register(fastifyWebsocket, {
            options: {
                clientTracking: true,
                maxPayload: 1024
            }
        });

        app.get("/socket", { websocket: true }, (socket, request) => {});
    },
    { name: "websocket", dependencies: [] }
);
