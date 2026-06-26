import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { Envelope } from "@proto";
import { clients } from "@core/app";
import { EntityNotFoundError } from "@core/errors/api";
import type { MongoGame } from "../entity";

const editableFields = ["name", "cooldown", "ended"] as const;
type EditableField = (typeof editableFields)[number];

type EditableFieldsBody = Partial<Pick<MongoGame, EditableField>>;

export const patch: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Body: EditableFieldsBody }
> = {
    method: "PATCH",
    url: "/",
    schema: {
        body: {
            type: "object",
            properties: {
                name: { type: "string", minLength: 1, maxLength: 32 },
                cooldown: { type: "integer", minimum: 100, maximum: 60000 },
                ended: { type: "boolean" }
                /*tag: {
                    oneOf: [
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$"
                        },
                        {
                            type: "string",
                            minLength: 2,
                            maxLength: 12,
                            pattern: "^[a-zA-Z0-9._-]+$"
                        }
                    ]
                }*/
            },
            additionalProperties: false,
            minProperties: 1
        }
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "1s"
        }
    },
    async handler(request, response) {
        const updates = request.body;

        const updated =
            await request.server.repository.games.collection.findOneAndUpdate(
                {
                    _id: request.server.game._id
                },
                { $set: updates },
                { returnDocument: "after" }
            );

        if (!updated) throw new EntityNotFoundError("game");

        Object.assign(request.server.game, updates);

        try {
            const message = Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: {
                    state: {
                        ...(updates.name !== undefined && {
                            name: updates.name
                        }),
                        ...(updates.cooldown !== undefined && {
                            cooldown: updates.cooldown
                        }),
                        ...(updates.ended !== undefined && {
                            ended: updates.ended
                        })
                    }
                }
            }).finish();

            for (const client of clients.all) {
                if (client.readyState === client.OPEN) {
                    client.send(message);
                }
            }
        } catch {}

        return response.code(200).send(updated);
    }
};
