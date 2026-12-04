#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
exec docker compose --env-file .env.local -f infra/compose.yaml exec -T api \
  node services/api/dist/scripts/reset-fixtures.js
