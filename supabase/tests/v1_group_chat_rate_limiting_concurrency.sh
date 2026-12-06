#!/usr/bin/env bash
# ============================================================================
# BHARDE. V1 — Independent-Session Concurrency & Rate Limit Verification Script
# ============================================================================
# Exercises parallel PostgreSQL sessions (competing INSERTs for group chat rate limits)
# using psql and transaction-scoped advisory locks / rolling window checks.
# ============================================================================

set -euo pipefail

CONTAINER_NAME="supabase_db_bharde-local"
DB_USER="postgres"
DB_NAME="postgres"

echo "=== BHARDE Phase C7: Concurrency & Rate Limit Test Harness ==="

if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER_NAME}$"; then
  echo "Error: Local Supabase container '${CONTAINER_NAME}' is not running."
  echo "This script requires a local PostgreSQL instance for execution."
  exit 1
fi

echo "Running SQL verification script inside isolated transaction..."
docker exec -i "${CONTAINER_NAME}" psql -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 -f /app/supabase/tests/v1_group_chat_rate_limiting_verification.sql

echo "=== Concurrency & Rate Limit Verification Completed Successfully ==="
