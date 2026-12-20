#!/usr/bin/env bash
# Deploy by hand from this machine. Pushing to main does the same through GitHub Actions.
#   bash deploy/vps/deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
HOST="${VPS:-hameed@104.207.84.128}"

bash build.sh
tar -czf - --exclude .env . | ssh "$HOST" 'bin/deploy-app perp'
