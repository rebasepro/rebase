#!/bin/sh
set -e

echo "🔄 Running database migrations..."
npx @ariga/atlas migrate apply --dir file://drizzle/migrations --url "$DATABASE_URL" 2>&1 || echo "⚠️ Migrations skipped or failed (non-fatal)"

echo "🚀 Starting Corabase backend..."
exec node dist/src/index.js
