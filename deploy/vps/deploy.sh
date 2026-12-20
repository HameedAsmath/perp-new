#!/usr/bin/env bash
# Build here (needs Bun), then copy to the VPS and restart. Run from anywhere:  bash deploy/vps/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST="${VPS:-hameed@104.207.84.128}"

bun install --frozen-lockfile
# generate never connects; the config just insists the variable exists
(cd packages/database && DATABASE_URL=postgresql://unused bunx prisma generate)
rm -rf deploy/vps/dist
for app in backend engine; do
  bun build "apps/$app/index.ts" --target=node --format=esm --external pg-native \
    --outfile "deploy/vps/dist/$app.mjs"
done

rsync -az --exclude .env deploy/vps/ "${HOST}:apps/perp/"
ssh "$HOST" 'cd ~/apps/perp && docker compose up -d --build --wait --wait-timeout 120 && docker compose ps'
