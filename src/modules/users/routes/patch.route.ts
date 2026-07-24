import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    EntityNotFoundError,
    NotEnoughPrivilegesError,
    AvatarRegionError,
    AvatarShapeError,
    AvatarSizeError,
} from "@core/errors/api";
import { UserRole } from "../entity";

export const patch: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    {
        Params: {
            id: string;
        };
        Body: {
            avatar?: {
                startX: number;
                startY: number;
                endX: number;
                endY: number;
            } | null;
        };
    }
> = {
    method: "PATCH",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    oneOf: [
                        {
                            type: "string",
                            const: "me",
                        },
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$",
                        },
                    ],
                },
            },
        },
        body: {
            type: "object",
            additionalProperties: false,
            properties: {
                avatar: {
                    oneOf: [
                        {
                            type: "object",
                            required: ["startX", "startY", "endX", "endY"],
                            additionalProperties: false,
                            properties: {
                                startX: { type: "integer", minimum: 0 },
                                startY: { type: "integer", minimum: 0 },
                                endX: { type: "integer", minimum: 1 },
                                endY: { type: "integer", minimum: 1 },
                            },
                        },
                        { type: "null" },
                    ],
                },
            },
        },
    },
    config: {
        rateLimit: {
            max: 3,
            timeWindow: "5s",
        },
    },
    async handler(request, response) {
        const isSelf = request.params.id === "me";
        const _id = isSelf ? request.user!._id : BigInt(request.params.id);

        if (!isSelf && UserRole.Moderator > request.user!.role)
            throw new NotEnoughPrivilegesError(UserRole.Moderator);

        const update: Record<string, any> = {};

        if ("avatar" in request.body) {
            if (request.body.avatar === null) {
                update.avatar = null;
            } else {
                const { startX, startY, endX, endY } = request.body.avatar!;
                const width = endX - startX;
                const height = endY - startY;

                const canvas = request.server.canvas;

                if (
                    startX >= endX ||
                    startY >= endY ||
                    endX > canvas.width ||
                    endY > canvas.height
                )
                    throw new AvatarRegionError();
                if (width !== height) throw new AvatarShapeError();
                if (width < 8 || height < 8) throw new AvatarSizeError();

                const buffer = await canvas.buildRegion(
                    startX,
                    startY,
                    endX,
                    endY,
                );
                const hash = await request.server.avatars.save(buffer);
                update.avatar = hash;
            }
        }

        if (!Object.keys(update).length) {
            return response.code(204).send();
        }

        const updated = await request.server.repository.users.updateOne(
            { _id },
            { $set: update },
        );
        if (!updated) throw new EntityNotFoundError("user");

        return response.code(200).send(updated);
    },
};
