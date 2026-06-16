import fp from "fastify-plugin";
import { CanvasRepository } from "@modules/canvas";
import { GameRepository } from "@modules/game";
import { UserRepository } from "@modules/users";
import { TagRepository } from "@modules/tags";
import { BanRepository } from "@modules/bans";
import { SessionRepository } from "@modules/auth";

declare module "fastify" {
    interface FastifyInstance {
        repository: {
            canvas: CanvasRepository;
            games: GameRepository;
            users: UserRepository;
            tags: TagRepository;
            bans: BanRepository;
            sessions: SessionRepository;
        };
    }
}

export const repository = fp(
    async function repository(app) {
        const [canvas, games, users, tags, bans, sessions] = await Promise.all([
            CanvasRepository.init(app.database.collection("pixels")),
            GameRepository.init(app.database.collection("games")),
            UserRepository.init(app.database.collection("users")),
            TagRepository.init(app.database.collection("tags")),
            BanRepository.init(app.database.collection("bans")),
            SessionRepository.init(app.database.collection("sessions"))
        ]);

        app.decorate("repository", {
            canvas,
            games,
            users,
            tags,
            bans,
            sessions
        });
    },
    { name: "repository", dependencies: ["database"] }
);
