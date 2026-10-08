import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { requireOwnedTag } from "../types";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { transfer } from "../service";
import { serializeTag } from "./serialize";
import { limit } from "@core/rate-limit";

export const transferTag: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Body: { user: string } }
> = {
    method: "POST",
    url: "/:id/transfer",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
        body: {
            type: "object",
            required: ["user"],
            additionalProperties: false,
            properties: { user: SNOWFLAKE_PARAM },
        },
    },
    config: { rateLimit: limit("sensitive") },
    async handler(request, response) {
        const tag = await requireOwnedTag(request, request.params.id);

        const updated = await transfer(
            request.server,
            tag,
            BigInt(request.body.user),
        );

        request.server.log.info(
            {
                tag: tag.id.toString(),
                from: tag.owner.toString(),
                to: request.body.user,
            },
            "tag.transferred",
        );

        return response.code(200).send(serializeTag(updated ?? tag));
    },
};
