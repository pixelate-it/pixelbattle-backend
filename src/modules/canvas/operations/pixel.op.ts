import { clients, type WebSocketOperation } from "@core/app";
import { EntityNotFoundError } from "@core/errors/api";
import { UserNotFoundError, UserCooldownError } from "@core/errors/websocket";
import { PixelOutOfBoundsError } from "@core/errors/websocket";
import { UserRole } from "@modules/users";
import { Envelope } from "@proto";
import { Cooldown, getIpAddress, translate } from "@utils";

const cooldown = new Cooldown<bigint>(60000);

export const pixel: WebSocketOperation = {
    payload: "pixel",
    async handler({ message, socket, request, tid }) {
        if (!request.auth.sid || !request.user) throw new UserNotFoundError();

        const session = await request.server.repository.sessions.findById(
            BigInt(request.auth.sid)
        );
        if (!session)
            throw new UserNotFoundError(); /* !!! SESSION REVOKED !!! */

        if (request.user.banned) return;

        if (cooldown.has(request.user._id))
            throw new UserCooldownError(cooldown.get(request.user._id)!);

        const { pixel } = message.client!;
        if (!pixel) return;

        const { id, color } = pixel;

        if (typeof id !== "number" || typeof color !== "number")
            return console.error("Invalid pixel data");
        if (
            id < 0 ||
            id >= request.server.canvas.width * request.server.canvas.height
        )
            throw new PixelOutOfBoundsError(
                request.server.canvas.width * request.server.canvas.height - 1
            );

        const px = request.server.canvas.getPixel(id);
        if (!px) throw new EntityNotFoundError("pixel");

        if (request.user.role < UserRole.Academy)
            cooldown.set(request.user._id, request.server.game.cooldown);

        const tag =
            request.user.role >= UserRole.Academy ? null : request.user.tag;

        request.server.canvas.setPixel({
            _id: id,
            color,
            tag,
            author: request.user._id
        });

        const { x, y } = request.server.canvas.startPointXY(id);

        request.server.log.info(
            {
                x,
                y,
                id: request.user._id.toString(),
                nickname: request.user.username,
                tag: tag?.toString() ?? "-",
                color: translate.string(color),
                ip: getIpAddress(request)
            },
            "pixel.place"
        );

        const sp = { id, color };

        const authorMessage = Envelope.encode({
            id: tid.nextId,
            timestamp: Date.now(),
            correlationId: message.id,
            server: {
                pixel: sp
            }
        }).finish();

        const broadcastMessage = Envelope.encode({
            id: 0,
            timestamp: Date.now(),
            server: {
                pixel: sp
            }
        }).finish();

        for (const client of clients.all) {
            if (client.readyState !== client.OPEN) continue;
            client.send(client === socket ? authorMessage : broadcastMessage);
        }
    }
};
