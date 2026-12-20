#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  bun install
fi

echo "Building Tailwind CSS..."
bun run build:css

echo "Running type check..."
bun run lint

echo "Running unit tests..."
./node_modules/.bin/tsx --test src/lib/mail-core.test.ts src/lib/welcome.test.ts

if [ "${1:-}" = "--build-only" ]; then
  echo "Build and checks completed."
  exit 0
fi

echo "Starting MailPulse Bun server..."
exec bun server.js
