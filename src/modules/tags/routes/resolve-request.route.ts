import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireOwnedTag } from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { acceptRequest, rejectRequest } from "../service";
import { limit } from "@core/rate-limit";

interface Params {
    id: string;
    requestId: string;
}

type Options = RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: Params }
>;

const schema: Options["schema"] = {
    params: {
        type: "object",
        required: ["id", "requestId"],
        properties: { id: SNOWFLAKE_PARAM, requestId: SNOWFLAKE_PARAM },
    },
};

const config: Options["config"] = { rateLimit: limit("manage") };

export const acceptTagRequest: Options = {
    method: "POST",
    url: "/:id/requests/:requestId/accept",
    schema,
    config,
    async handler(request, response) {
        const tag = await requireOwnedTag(request, request.params.id);

        const joined = await acceptRequest(
            request.server,
            tag,
            BigInt(request.params.requestId),
            request.user!.id,
        );

        /* `joined: false` means the applicant had already joined somewhere
         * else - the request is resolved either way, but the owner should see
         * that no one arrived. */
        return response.code(200).send({ joined });
    },
};

export const rejectTagRequest: Options = {
    method: "POST",
    url: "/:id/requests/:requestId/reject",
    schema,
    config,
    async handler(request, response) {
        const tag = await requireOwnedTag(request, request.params.id);

        await rejectRequest(
            request.server,
            tag,
            BigInt(request.params.requestId),
            request.user!.id,
        );

        return response.code(204).send();
    },
};
