FROM oven/bun:1.3-alpine

RUN apk add --no-cache libstdc++ libgcc

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY package.json tsconfig.json bun.lock ./
COPY src ./src
COPY assets ./assets
COPY shared ./shared

CMD ["bun", "run", "./src/core/index.ts"]
