# Runs the bundles made by deploy.sh. Node, not Bun: the VPS's CPU lacks SSE4.2, which Bun needs.
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY dist/ ./
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "backend.mjs"]
