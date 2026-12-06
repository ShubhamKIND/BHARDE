#!/usr/bin/env bash
# ============================================================================
# BHARDE. V1 — True Concurrency & Race Condition Test Harness for Phase C7
# ============================================================================
# Purpose:
#   Validates true PostgreSQL session-level concurrency for group chat rate limiting
#   and idempotent duplicate nonce recovery using independent background psql processes.
#
# Prerequisites:
#   - Bash shell environment (Bash 4.0+)
#   - PostgreSQL client CLI (`psql` 13+)
#   - Disposable test database connection string set via DATABASE_URL environment variable.
#     (Example: postgresql://postgres:postgres@127.0.0.1:54322/postgres)
#
# Safety Guarantees:
#   - ABSOLUTELY FORBIDDEN against production project (kofhqrljewzcplsmetdn).
#   - Guarded against production project references in DATABASE_URL.
#   - Uses isolated disposable test accounts, groups, and robust EXIT/INT/TERM cleanup traps.
# ============================================================================

set -euo pipefail

DATABASE_URL="${DATABASE_URL:-}"

if [ -z "${DATABASE_URL}" ]; then
  echo "Error: DATABASE_URL environment variable is not set."
  echo "Usage: DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' ./v1_group_chat_true_concurrency.sh"
  exit 1
fi

# Strict Production Guard: Reject production project reference immediately
if echo "${DATABASE_URL}" | grep -qi "kofhqrljewzcplsmetdn"; then
  echo "FATAL ERROR: Production Supabase project reference 'kofhqrljewzcplsmetdn' detected in DATABASE_URL!"
  echo "This test harness refuses to execute against production."
  exit 1
fi

# Track disposable fixture identifiers for cleanup trap
TEST_USER_ID=""
TEST_GROUP_ID=""
TEST_MEMBER_ID=""
TEST_NONCE_DUP=""
CLEANUP_RUN=0

cleanup() {
  local exit_code=$?
  if [ "${CLEANUP_RUN}" -eq 1 ]; then
    return
  fi
  CLEANUP_RUN=1

  # Clean up temporary log files if they exist
  rm -f /tmp/race_1_out.log /tmp/race_2_out.log /tmp/nonce_1_out.log /tmp/nonce_2_out.log > /dev/null 2>&1 || true

  if [ -n "${TEST_GROUP_ID}" ] && [ -n "${TEST_USER_ID}" ]; then
    echo "Running cleanup for disposable test fixture (Group: ${TEST_GROUP_ID}, User: ${TEST_USER_ID})..."
    local cleanup_sql="
    DELETE FROM public.group_messages WHERE group_id = '${TEST_GROUP_ID}';
    DELETE FROM public.group_members WHERE group_id = '${TEST_GROUP_ID}';
    DELETE FROM public.groups WHERE id = '${TEST_GROUP_ID}';
    DELETE FROM public.profiles WHERE id = '${TEST_USER_ID}';
    DELETE FROM auth.users WHERE id = '${TEST_USER_ID}';
    "
    psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${cleanup_sql}" > /dev/null 2>&1 || true
    echo "Cleanup completed."
  fi

  exit "${exit_code}"
}

trap cleanup EXIT INT TERM

echo "=== BHARDE Phase C7: True Concurrency Test Harness ==="
echo "Target Database: [Connection string verified safe — production rejected]"

# Test Setup: Create disposable test user, group, and membership
SETUP_SQL="
BEGIN;
CREATE TEMP TABLE test_state (
  user_id uuid DEFAULT gen_random_uuid(),
  group_id uuid DEFAULT gen_random_uuid(),
  member_id uuid DEFAULT gen_random_uuid(),
  nonce_duplicate uuid DEFAULT gen_random_uuid()
);
INSERT INTO test_state DEFAULT VALUES;
SELECT user_id || '|' || group_id || '|' || member_id || '|' || nonce_duplicate FROM test_state;
"

echo "Setting up disposable test fixture..."
FIXTURE_INFO=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "${SETUP_SQL}" | tail -n 1)
IFS='|' read -r TEST_USER_ID TEST_GROUP_ID TEST_MEMBER_ID TEST_NONCE_DUP <<< "${FIXTURE_INFO}"

if [ -z "${TEST_USER_ID}" ] || [ -z "${TEST_GROUP_ID}" ]; then
  echo "Error: Failed to generate disposable test identifiers."
  exit 1
fi

echo "Disposable Test User: ${TEST_USER_ID}"
echo "Disposable Test Group: ${TEST_GROUP_ID}"

# Seed auth.users, profiles, group, membership, and 19 messages sequentially
SEED_SQL="
INSERT INTO auth.users (id, email)
VALUES ('${TEST_USER_ID}', 'concurrency_test_' || '${TEST_USER_ID}' || '@example.com');

INSERT INTO public.profiles (id, display_name)
VALUES ('${TEST_USER_ID}', 'Concurrency User');

INSERT INTO public.groups (id, name, created_by)
VALUES ('${TEST_GROUP_ID}', 'Concurrency Group', '${TEST_USER_ID}');

INSERT INTO public.group_members (id, group_id, user_id, display_name)
VALUES ('${TEST_MEMBER_ID}', '${TEST_GROUP_ID}', '${TEST_USER_ID}', 'Concurrency User');

-- Seed 19 messages
DO \$\$
DECLARE
  i int;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
  PERFORM set_config('role', 'authenticated', true);
  FOR i IN 1..19 LOOP
    INSERT INTO public.group_messages (group_id, body, client_nonce)
    VALUES ('${TEST_GROUP_ID}', 'Seed message ' || i, gen_random_uuid());
  END LOOP;
END;
\$\$;
"

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${SEED_SQL}" > /dev/null
echo "Successfully seeded auth user, profile, group, membership, and 19 messages."

# ----------------------------------------------------------------------------
# Test 1: Rate Limit Race (20 messages/min ceiling)
# ----------------------------------------------------------------------------
echo "Running Test 1: Racing two simultaneous message inserts at the 20 msg/min boundary..."

RACE_SQL_1="
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Concurrent Race Message A', gen_random_uuid());
"

RACE_SQL_2="
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Concurrent Race Message B', gen_random_uuid());
"

# Spawn parallel background psql sessions with verbose error output enabled (-v ON_ERROR_STOP=1)
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${RACE_SQL_1}" > /tmp/race_1_out.log 2>&1 &
PID_1=$!

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${RACE_SQL_2}" > /tmp/race_2_out.log 2>&1 &
PID_2=$!

# Ensure background processes finish before evaluating results
set +e
wait $PID_1
EXIT_1=$?
wait $PID_2
EXIT_2=$?
set -e

OUT_1=$(cat /tmp/race_1_out.log)
OUT_2=$(cat /tmp/race_2_out.log)

echo "Session 1 Exit: ${EXIT_1} | Output: ${OUT_1}"
echo "Session 2 Exit: ${EXIT_2} | Output: ${OUT_2}"

SUCCESS_COUNT=0
RATELIMIT_COUNT=0
UNEXPECTED_ERROR=0

if [ ${EXIT_1} -eq 0 ]; then
  SUCCESS_COUNT=$((SUCCESS_COUNT + 1))
elif echo "${OUT_1}" | grep -q "P0429"; then
  RATELIMIT_COUNT=$((RATELIMIT_COUNT + 1))
else
  UNEXPECTED_ERROR=$((UNEXPECTED_ERROR + 1))
fi

if [ ${EXIT_2} -eq 0 ]; then
  SUCCESS_COUNT=$((SUCCESS_COUNT + 1))
elif echo "${OUT_2}" | grep -q "P0429"; then
  RATELIMIT_COUNT=$((RATELIMIT_COUNT + 1))
else
  UNEXPECTED_ERROR=$((UNEXPECTED_ERROR + 1))
fi

echo "Test 1 Summary: Successes=${SUCCESS_COUNT}, RateLimited(P0429)=${RATELIMIT_COUNT}, UnexpectedErrors=${UNEXPECTED_ERROR}"

if [ ${UNEXPECTED_ERROR} -gt 0 ] || [ ${SUCCESS_COUNT} -ne 1 ] || [ ${RATELIMIT_COUNT} -ne 1 ]; then
  echo "CONCURRENCY_TEST_1_FAILED: Expected exactly 1 success and 1 P0429 rate limit violation with zero unexpected errors."
  exit 1
fi
echo "Test 1 PASSED: Advisory lock correctly serialized concurrent inserts and enforced rate limit."

# ----------------------------------------------------------------------------
# Test 2: Duplicate client_nonce Idempotency Race
# ----------------------------------------------------------------------------
echo "Running Test 2: Racing two simultaneous inserts with identical client_nonce..."

NONCE_RACE_SQL_1="
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Duplicate Nonce Attempt 1', '${TEST_NONCE_DUP}');
"

NONCE_RACE_SQL_2="
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Duplicate Nonce Attempt 2', '${TEST_NONCE_DUP}');
"

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${NONCE_RACE_SQL_1}" > /tmp/nonce_1_out.log 2>&1 &
PID_3=$!

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${NONCE_RACE_SQL_2}" > /tmp/nonce_2_out.log 2>&1 &
PID_4=$!

set +e
wait $PID_3
EXIT_3=$?
wait $PID_4
EXIT_4=$?
set -e

NONCE_OUT_1=$(cat /tmp/nonce_1_out.log)
NONCE_OUT_2=$(cat /tmp/nonce_2_out.log)

echo "Nonce Session 1 Exit: ${EXIT_3} | Output: ${NONCE_OUT_1}"
echo "Nonce Session 2 Exit: ${EXIT_4} | Output: ${NONCE_OUT_2}"

NONCE_SUCCESS_COUNT=0
UNIQUE_FAIL_COUNT=0
NONCE_UNEXPECTED_ERROR=0

if [ ${EXIT_3} -eq 0 ]; then
  NONCE_SUCCESS_COUNT=$((NONCE_SUCCESS_COUNT + 1))
elif echo "${NONCE_OUT_1}" | grep -q "23505"; then
  UNIQUE_FAIL_COUNT=$((UNIQUE_FAIL_COUNT + 1))
else
  NONCE_UNEXPECTED_ERROR=$((NONCE_UNEXPECTED_ERROR + 1))
fi

if [ ${EXIT_4} -eq 0 ]; then
  NONCE_SUCCESS_COUNT=$((NONCE_SUCCESS_COUNT + 1))
elif echo "${NONCE_OUT_2}" | grep -q "23505"; then
  UNIQUE_FAIL_COUNT=$((UNIQUE_FAIL_COUNT + 1))
else
  NONCE_UNEXPECTED_ERROR=$((NONCE_UNEXPECTED_ERROR + 1))
fi

echo "Test 2 Summary: Successes=${NONCE_SUCCESS_COUNT}, UniqueViolation(23505)=${UNIQUE_FAIL_COUNT}, UnexpectedErrors=${NONCE_UNEXPECTED_ERROR}"

if [ ${NONCE_UNEXPECTED_ERROR} -gt 0 ] || [ ${NONCE_SUCCESS_COUNT} -ne 1 ] || [ ${UNIQUE_FAIL_COUNT} -ne 1 ]; then
  echo "CONCURRENCY_TEST_2_FAILED: Expected exactly 1 success and 1 unique constraint violation (23505) with zero unexpected errors."
  exit 1
fi
echo "Test 2 PASSED: Unique index and trigger idempotency bypass correctly handled concurrent duplicate nonces."

echo "=== ALL TRUE CONCURRENCY TESTS PASSED SUCCESSFULLY ==="
