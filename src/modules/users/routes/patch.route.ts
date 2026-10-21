import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { NotEnoughPrivilegesError, UsernameTakenError } from "../errors";
import {
    AvatarRegionError,
    AvatarShapeError,
    AvatarSizeError,
    AvatarTooLargeError,
    EntityNotFoundError,
} from "@core/errors/api";
import { isDuplicateKeyError } from "@core/database";
import { UserRole } from "../entity";
import {
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
    USERNAME_PATTERN,
} from "../username";
import { serializeProfile } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

/** Generous for a profile picture, far below a full-canvas (4096) encode. */
const MAX_AVATAR_SIZE = 512;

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
                        SNOWFLAKE_PARAM,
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
                    minLength: USERNAME_MIN_LENGTH,
                    maxLength: USERNAME_MAX_LENGTH,
                    pattern: USERNAME_PATTERN,
                },
                avatar: {
                    oneOf: [
                        {
                            type: "object",
                            required: ["startX", "startY", "endX", "endY"],
                            additionalProperties: false,
                            properties: {
                                /* Signed, like every coordinate: the floor of
                                 * 0 that used to be here would refuse a crop
                                 * of anything an expansion added to the left
                                 * or the top. Bounded by the canvas' window
                                 * below, where it is known. */
                                startX: { type: "integer" },
                                startY: { type: "integer" },
                                endX: { type: "integer" },
                                endY: { type: "integer" },
                            },
                        },
                        { type: "null" },
                    ],
                },
            },
        },
    },
    config: { rateLimit: limit("write") },
    async handler(request, response) {
        const isSelf = request.params.id === "me";
        const id = isSelf ? request.user!.id : BigInt(request.params.id);

        if (!isSelf && UserRole.Moderator > request.user!.role)
            throw new NotEnoughPrivilegesError(UserRole.Moderator);

        /* Loading the target is not optional for a moderator: without it the
         * role check above is only "am I a moderator", which lets any
         * moderator rename or de-avatar an admin. It doubles as the cache warm
         * the rename below needs. */
        const target = await request.server.repository.users.findById(id);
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

                /* Against the canvas' window, not its size: the crop is
                 * named in coordinates like everything else, and a season
                 * expanded left or up has plenty of canvas below zero. */
                if (
                    startX >= endX ||
                    startY >= endY ||
                    startX < canvas.minX ||
                    startY < canvas.minY ||
                    endX > canvas.minX + canvas.width ||
                    endY > canvas.minY + canvas.height
                )
                    throw new AvatarRegionError();
                if (width !== height) throw new AvatarShapeError();
                if (width < 8 || height < 8) throw new AvatarSizeError();
                /* An avatar is a small profile image, not a full-canvas
                 * export - without this, a crop up to the canvas' own max
                 * (4096x4096) is reachable as a "profile avatar," turning a
                 * self-service PATCH into a full-canvas PNG encode. */
                if (width > MAX_AVATAR_SIZE)
                    throw new AvatarTooLargeError(MAX_AVATAR_SIZE);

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
            .updateOne({ id }, update)
            .catch((err: unknown) => {
                if (isDuplicateKeyError(err, "users_username_ci_uidx"))
                    throw new UsernameTakenError();
                throw err;
            });

        if (!updated) throw new EntityNotFoundError("user");

        /* The same shape GET sends. The client replaces its whole profile
         * object with this response, so anything shaped differently here shows
         * up as the profile losing whatever this route left out. */
        return (
            response
                .code(200)
                // The caller is the user or a moderator - both may see a ban.
                .send(
                    await serializeProfile(
                        request.server,
                        updated,
                        isSelf,
                        true,
                    ),
                )
        );
    },
};
