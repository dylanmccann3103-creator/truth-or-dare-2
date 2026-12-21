#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

ARCH=$(uname -m)
if [ "$ARCH" = "arm64" ] && [ -f "./node-arm64" ]; then
  NODE="./node-arm64"
  chmod +x "./node-arm64"
elif [ "$ARCH" = "x86_64" ] && [ -f "./node-x64" ]; then
  NODE="./node-x64"
  chmod +x "./node-x64"
else
  NODE="node"
fi
# macOS blocks downloaded binaries (Gatekeeper quarantine); clear the flag
[ "$(uname)" = "Darwin" ] && xattr -dr com.apple.quarantine . 2>/dev/null || true

if [ ! -d "node_modules" ]; then
  echo ""
  echo " Installing dependencies... (first run only)"
  echo ""
  npm install
  echo ""
fi

echo ""
echo " Starting Truth or Dare 2.0..."
echo ""
"$NODE" update.js
"$NODE" server.js
