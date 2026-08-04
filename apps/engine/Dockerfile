# Build context must be the monorepo root (bun workspaces resolve `database`/`types` from there).
FROM oven/bun:1

WORKDIR /app

COPY . .

RUN bun install --frozen-lockfile
RUN bunx prisma generate --schema packages/database/prisma/schema.prisma

WORKDIR /app/apps/engine

ENV NODE_ENV=production

CMD ["bun", "run", "index.ts"]
