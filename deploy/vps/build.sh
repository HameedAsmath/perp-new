#!/usr/bin/env bash
# Bundle the backend and engine into deploy/vps/dist (needs Bun). Used by deploy.sh and GitHub Actions.
set -euo pipefail
cd "$(dirname "$0")/../.."

bun install --frozen-lockfile
# generate never connects; the config just insists the variable exists
(cd packages/database && DATABASE_URL=postgresql://unused bunx prisma generate)
rm -rf deploy/vps/dist
for app in backend engine; do
  bun build "apps/$app/index.ts" --target=node --format=esm --external pg-native \
    --define 'process.env.NODE_ENV="production"' \
    --outfile "deploy/vps/dist/$app.mjs"
done
