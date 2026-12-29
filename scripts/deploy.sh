#!/bin/bash
# deploy — build + test + validate + rsync (full source code + build artifacts) to extensions.
# This script does not restart the gateway; gateway restart requires separate approval. (Rule #76)
set -euo pipefail
cd "$(dirname "$0")/.."

echo "[1/5] build..."
npm run build

echo "[2/5] test..."
npm test

echo "[3/5] plugin build（tsc + gen-manifest + openclaw plugins build）..."
npm run plugin:build

echo "[4/5] plugin validate..."
openclaw plugins validate

echo "[5/5] rsync -> ~/.openclaw/extensions/harness-bridge-opencode"
DEST="$HOME/.openclaw/extensions/harness-bridge-opencode"
mkdir -p "$DEST"
# Sync the full source code + build artifacts + runtime dependencies (Rule #76: full sync, not build artifacts only)
rsync -a \
  --exclude '.git' \
  --exclude 'tests' \
  --exclude 'docs' \
  --exclude 'reports' \
  --exclude 'P0-*.md' \
  --exclude '*.log' \
  --exclude '.DS_Store' \
  ./ "$DEST/"

echo "DEPLOY OK -> $DEST"
echo "SMOKE HINT: restart the gateway (requires approval) to load harness-bridge-opencode."
