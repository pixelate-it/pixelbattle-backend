FROM oven/bun:1.4-alpine

RUN apk add --no-cache libstdc++ libgcc

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile

COPY src ./src
COPY assets ./assets
COPY molten ./molten
COPY shared ./shared
COPY proto ./proto

RUN bun run proto:generate:build

CMD ["bun", "run", "./src/core/index.ts"]
