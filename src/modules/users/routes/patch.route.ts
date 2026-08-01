import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import {
    EntityNotFoundError,
    NotEnoughPrivilegesError,
    AvatarRegionError,
    AvatarShapeError,
    AvatarSizeError,
    UsernameTakenError,
} from "@core/errors/api";
import { UserRole } from "../entity";
import { serializeProfile } from "./serialize";

/* Kept in sync with USERNAME_PATTERN in the frontend's src/utils/username.ts -
 * the client validates for feedback, this is the one that actually matters. */
const USERNAME_PATTERN = "^[a-zA-Z0-9_.-]+$";

/** Mongo's duplicate-key error, raised by the unique index on `username`. */
const DUPLICATE_KEY = 11000;

export const patch: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    {
        Params: {
            id: string;
        };
        Body: {
            username?: string;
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
                username: {
                    type: "string",
                    minLength: 3,
                    maxLength: 16,
                    pattern: USERNAME_PATTERN,
                },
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

        /* Loading the target is not optional for a moderator: without it the
         * role check above is only "am I a moderator", which lets any
         * moderator rename or de-avatar an admin. It doubles as the cache warm
         * the rename below needs. */
        const target = await request.server.repository.users.findById(_id);
        if (!target) throw new EntityNotFoundError("user");

        /* No acting on your equals or superiors - the same rule the frontend's
         * ProfileView/permissions.ts shows the button by. */
        if (!isSelf && request.user!.role <= target.role)
            throw new NotEnoughPrivilegesError(UserRole.Moderator);

        const update: Record<string, any> = {};

        if (request.body.username !== undefined) {
            /* "username" is a secondary cache key. updateOne() can only evict
             * the stale "username:<old>" pointer if it can see the pre-update
             * document in the cache as an object - otherwise that pointer
             * survives its TTL and resolves to the *renamed* document, so
             * findByUsername(<old>) keeps hitting the same user for a minute.
             * The findById above is what puts the old document there. */
            update.username = request.body.username;
        }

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

        /* `username` carries a unique index, so a race between two people
         * claiming the same name surfaces here rather than at validation
         * time - translate it instead of leaking a 500. */
        const updated = await request.server.repository.users
            .updateOne({ _id }, { $set: update })
            .catch((err: { code?: number }) => {
                if (err?.code === DUPLICATE_KEY) throw new UsernameTakenError();
                throw err;
            });

        if (!updated) throw new EntityNotFoundError("user");

        /* The same shape GET sends. The client replaces its whole profile
         * object with this response, so anything shaped differently here shows
         * up as the profile losing whatever this route left out. */
        return response
            .code(200)
            .send(await serializeProfile(request.server, updated, isSelf));
    },
};
