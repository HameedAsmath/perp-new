# Build context must be the monorepo root (bun workspaces resolve `database`/`types` from there).
FROM oven/bun:1

WORKDIR /app

COPY . .

RUN bun install --frozen-lockfile
RUN bunx prisma generate --schema packages/database/prisma/schema.prisma

WORKDIR /app/apps/backend

ENV NODE_ENV=production

EXPOSE 4000

CMD ["bun", "run", "index.ts"]
