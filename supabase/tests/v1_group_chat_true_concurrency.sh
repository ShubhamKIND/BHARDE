#!/usr/bin/env bash
# ============================================================================
# BHARDE. V1 — True Concurrency & PID-Level Lock-Wait Test Harness for Phase C7
# ============================================================================
# Purpose:
#   Validates true PostgreSQL session-level concurrency for group chat rate limiting
#   and idempotent duplicate nonce recovery using independent background psql processes
#   with unique per-run application_name PIDs, pg_blocking_pids() observation,
#   exact 64-bit advisory key bitwise matching (classid/objid), and hardened target guards.
#
# Prerequisites:
#   - Bash shell environment (Bash 4.0+)
#   - PostgreSQL client CLI (`psql` 13+)
#   - Disposable test database connection string set via DATABASE_URL environment variable.
#   - Explicit confirmation via BHARDE_DISPOSABLE_CONFIRMED=1.
#
# Safety Guarantees:
#   - ABSOLUTELY FORBIDDEN against production project (kofhqrljewzcplsmetdn).
#   - Parsed hostname/username validation rejecting production and allowing only
#     disposable project ref (kofundhejbubpvspllhf) or explicitly opted-in local targets.
#   - Uses isolated disposable test accounts, groups, unique temp log directories,
#     and robust EXIT/INT/TERM cleanup traps terminating and waiting for child processes.
# ============================================================================

set -euo pipefail

DATABASE_URL="${DATABASE_URL:-}"
BHARDE_DISPOSABLE_CONFIRMED="${BHARDE_DISPOSABLE_CONFIRMED:-}"

if [ -z "${DATABASE_URL}" ]; then
  echo "Error: DATABASE_URL environment variable is not set."
  echo "Usage: BHARDE_DISPOSABLE_CONFIRMED=1 DATABASE_URL='...' ./v1_group_chat_true_concurrency.sh"
  exit 1
fi

if [ "${BHARDE_DISPOSABLE_CONFIRMED}" != "1" ]; then
  echo "Error: You must set BHARDE_DISPOSABLE_CONFIRMED=1 to explicitly confirm execution against a disposable test database."
  exit 1
fi

# ----------------------------------------------------------------------------
# 1. Hardened Connection-Target Verification (Strict Host & Username Parsing)
# ----------------------------------------------------------------------------
DB_USER_PART=$(echo "${DATABASE_URL}" | sed -E 's#^postgres(ql)?://([^@]+)@.+$#\2#' || true)
DB_HOST_PART=$(echo "${DATABASE_URL}" | sed -E 's#^postgres(ql)?://([^@]+@)?([^:/]+).*$#\3#' || true)

if [ -z "${DB_HOST_PART}" ]; then
  echo "FATAL ERROR: Could not parse host from DATABASE_URL. Execution aborted for safety."
  exit 1
fi

# Strict Production Guard: Reject production project reference in hostname or username
if echo "${DB_HOST_PART}" | grep -qi "kofhqrljewzcplsmetdn" || echo "${DB_USER_PART}" | grep -qi "kofhqrljewzcplsmetdn"; then
  echo "FATAL ERROR: Production Supabase project reference 'kofhqrljewzcplsmetdn' detected in DATABASE_URL host or username!"
  echo "This test harness refuses to execute against production."
  exit 1
fi

# Target verification: Must be explicit local opt-in (localhost / 127.0.0.1 / ::1) or authorized test project (kofundhejbubpvspllhf)
IS_LOCAL=0
IS_AUTHORIZED_DISPOSABLE=0

if echo "${DB_HOST_PART}" | grep -qiE "^(localhost|127\.0\.0\.1|::1)$"; then
  IS_LOCAL=1
fi

if echo "${DB_HOST_PART}" | grep -qi "kofundhejbubpvspllhf" || echo "${DB_USER_PART}" | grep -qi "kofundhejbubpvspllhf"; then
  if echo "${DB_HOST_PART}" | grep -qiE "kofundhejbubpvspllhf(\.supabase\.co|\.pooler\.supabase\.com)?$" || echo "${DB_USER_PART}" | grep -qi "kofundhejbubpvspllhf"; then
    IS_AUTHORIZED_DISPOSABLE=1
  fi
fi

if [ "${IS_LOCAL}" -eq 0 ] && [ "${IS_AUTHORIZED_DISPOSABLE}" -eq 0 ]; then
  echo "FATAL ERROR: Target database host '${DB_HOST_PART}' is neither explicitly local nor authorized disposable project 'kofundhejbubpvspllhf'."
  echo "Execution aborted for safety."
  exit 1
fi

# Track disposable fixture identifiers for cleanup trap
TEST_USER_ID=""
TEST_GROUP_ID=""
TEST_MEMBER_ID=""
TEST_NONCE_DUP=""
CLEANUP_RUN=0

# Unique per-run namespace for session application names
RUN_ID=$(date +%s%N)_$RANDOM
APP_NAME_A="bharde_${RUN_ID}_a"
APP_NAME_B="bharde_${RUN_ID}_b"
APP_NAME_NONCE_A="bharde_${RUN_ID}_nonce_a"
APP_NAME_NONCE_B="bharde_${RUN_ID}_nonce_b"

# Unique temporary directory for process logs
LOG_DIR=$(mktemp -d)
PID_LIST=()

cleanup() {
  local exit_code=$?
  if [ "${CLEANUP_RUN}" -eq 1 ]; then
    return
  fi
  CLEANUP_RUN=1

  # Terminate and wait for any active child background processes
  if [ ${#PID_LIST[@]} -gt 0 ]; then
    for pid in "${PID_LIST[@]}"; do
      kill "${pid}" > /dev/null 2>&1 || true
    done
    wait "${PID_LIST[@]}" > /dev/null 2>&1 || true
  fi

  # Clean up temporary log directory
  rm -rf "${LOG_DIR}" > /dev/null 2>&1 || true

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

echo "=== BHARDE Phase C7: True Concurrency & PID-Level Lock-Wait Test Harness ==="
echo "Target Database: [Verified safe — production rejected, target is authorized disposable or local]"

# Verify connected database identity prior to creating any fixtures
IDENTITY_CHECK=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "SELECT current_database() || '|' || current_user || '|' || current_setting('server_version');" || echo "FAILED")
if [ "${IDENTITY_CHECK}" = "FAILED" ]; then
  echo "FATAL ERROR: Failed to connect to target database to verify identity."
  exit 1
fi
echo "Database Connection Verified: Active and responsive."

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
# Test 1: Rate Limit PID-Level Concurrency Proof & Exact Advisory Key Matching
# ----------------------------------------------------------------------------
echo "Running Test 1: Exact advisory-key matching & rate limit race..."

RACE_SQL_A="
\set ON_ERROR_STOP on
SET application_name = '${APP_NAME_A}';
BEGIN;
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Barrier Message A (20th)', gen_random_uuid());
SELECT pg_sleep(8);
COMMIT;
"

RACE_SQL_B="
\set ON_ERROR_STOP on
SET application_name = '${APP_NAME_B}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Barrier Message B (21st overflow)', gen_random_uuid());
"

# Launch Session A in background
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${RACE_SQL_A}" > "${LOG_DIR}/race_1_out.log" 2>&1 &
PID_1=$!
PID_LIST+=("${PID_1}")

# Synchronize PID capture: Wait until Session A appears in pg_stat_activity with unique application_name
SESSION_A_PID=""
for i in {1..30}; do
  SESSION_A_PID=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT pid FROM pg_stat_activity WHERE application_name = '${APP_NAME_A}' AND state = 'active' LIMIT 1;
  " 2>/dev/null || echo "")
  if [ -n "${SESSION_A_PID}" ] && [[ "${SESSION_A_PID}" =~ ^[0-9]+$ ]]; then
    break
  fi
  sleep 0.1
done

if [ -z "${SESSION_A_PID}" ] || ! [[ "${SESSION_A_PID}" =~ ^[0-9]+$ ]]; then
  echo "CONCURRENCY_TEST_1_NOT_VERIFIED: Could not reliably discover active PostgreSQL backend PID for Session A."
  exit 1
fi
echo "Verified Active Backend PID for Session A: ${SESSION_A_PID}"

# Launch Session B in background
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${RACE_SQL_B}" > "${LOG_DIR}/race_2_out.log" 2>&1 &
PID_2=$!
PID_LIST+=("${PID_2}")

# Synchronize PID capture for Session B
SESSION_B_PID=""
for i in {1..30}; do
  SESSION_B_PID=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT pid FROM pg_stat_activity WHERE application_name = '${APP_NAME_B}' AND state = 'active' LIMIT 1;
  " 2>/dev/null || echo "")
  if [ -n "${SESSION_B_PID}" ] && [[ "${SESSION_B_PID}" =~ ^[0-9]+$ ]]; then
    break
  fi
  sleep 0.1
done

if [ -z "${SESSION_B_PID}" ] || ! [[ "${SESSION_B_PID}" =~ ^[0-9]+$ ]]; then
  echo "CONCURRENCY_TEST_1_NOT_VERIFIED: Could not reliably discover active PostgreSQL backend PID for Session B."
  exit 1
fi
echo "Verified Active Backend PID for Session B: ${SESSION_B_PID}"

# Compute exact migration advisory lock key bigint and split into classid/objid (upper/lower 32-bits)
EXACT_ADVISORY_KEY=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
  SELECT hashtextextended('chat_rate:' || '${TEST_GROUP_ID}' || ':' || '${TEST_USER_ID}', 0);
" 2>/dev/null || echo "0")

if [ "${EXACT_ADVISORY_KEY}" = "0" ] || [ -z "${EXACT_ADVISORY_KEY}" ]; then
  echo "CONCURRENCY_TEST_1_NOT_VERIFIED: Failed to compute exact advisory lock key."
  exit 1
fi

echo "Computed Migration Advisory Lock Key: ${EXACT_ADVISORY_KEY}"

# Deterministic Exact Advisory Key Lock-Wait Observer Loop
echo "Observing pg_blocking_pids() and pg_locks classid/objid to verify Session B is blocked by Session A on exact advisory lock..."
BLOCKED_CONFIRMED=0
for i in {1..30}; do
  CHECK_BLOCKED=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT CASE 
      WHEN ${SESSION_A_PID} = ANY(pg_blocking_pids(${SESSION_B_PID})) AND EXISTS (
        SELECT 1 FROM pg_locks 
        WHERE pid = ${SESSION_B_PID} 
          AND granted = false 
          AND locktype = 'advisory'
          AND classid = ((${EXACT_ADVISORY_KEY}::bigint >> 32) & 4294967295)::integer
          And objid = (${EXACT_ADVISORY_KEY}::bigint & 4294967295)::integer
          AND objsubid = 1
      ) THEN 1 
      ELSE 0 
    END;
  " 2>/dev/null || echo "0")

  if [ "${CHECK_BLOCKED}" = "1" ]; then
    echo "Deterministically verified: Session B (${SESSION_B_PID}) is blocked by Session A (${SESSION_A_PID}) on exact advisory key classid/objid."
    BLOCKED_CONFIRMED=1
    break
  fi
  sleep 0.2
done

if [ "${BLOCKED_CONFIRMED}" -eq 0 ]; then
  echo "CONCURRENCY_TEST_1_NOT_VERIFIED: Exact advisory lock blocking relationship between ${SESSION_A_PID} and ${SESSION_B_PID} was not observed within timeout."
  exit 1
fi

# Wait for both background processes to finish
set +e
wait "${PID_1}"
EXIT_1=$?
wait "${PID_2}"
EXIT_2=$?
set -e

OUT_1=$(cat "${LOG_DIR}/race_1_out.log")
OUT_2=$(cat "${LOG_DIR}/race_2_out.log")

echo "Session A Exit: ${EXIT_1} | Output: ${OUT_1}"
echo "Session B Exit: ${EXIT_2} | Output: ${OUT_2}"

SUCCESS_COUNT=0
RATELIMIT_COUNT=0
UNEXPECTED_ERROR=0

check_result() {
  local exit_code=$1
  local output=$2
  if [ "${exit_code}" -eq 0 ]; then
    SUCCESS_COUNT=$((SUCCESS_COUNT + 1))
  elif echo "${output}" | grep -q "P0429"; then
    RATELIMIT_COUNT=$((RATELIMIT_COUNT + 1))
  else
    UNEXPECTED_ERROR=$((UNEXPECTED_ERROR + 1))
  fi
}

check_nonce_result() {
  local exit_code=$1
  local output=$2
  if [ "${exit_code}" -eq 0 ]; then
    NONCE_SUCCESS_COUNT=$((NONCE_SUCCESS_COUNT + 1))
  elif echo "${output}" | grep -q "23505"; then
    UNIQUE_FAIL_COUNT=$((UNIQUE_FAIL_COUNT + 1))
  else
    NONCE_UNEXPECTED_ERROR=$((NONCE_UNEXPECTED_ERROR + 1))
  fi
}

check_result "${EXIT_1}" "${OUT_1}"
check_result "${EXIT_2}" "${OUT_2}"

echo "Test 1 Summary: Successes=${SUCCESS_COUNT}, RateLimited(P0429)=${RATELIMIT_COUNT}, UnexpectedErrors=${UNEXPECTED_ERROR}"

if [ ${UNEXPECTED_ERROR} -gt 0 ] || [ ${SUCCESS_COUNT} -ne 1 ] || [ ${RATELIMIT_COUNT} -ne 1 ]; then
  echo "CONCURRENCY_TEST_1_FAILED: Expected exactly 1 success and 1 P0429 rate limit violation with zero unexpected errors."
  exit 1
fi
echo "Test 1 PASSED: Exact advisory-key matching and pg_blocking_pids() synchronization successfully enforced rate limit."

# ----------------------------------------------------------------------------
# Test 2: Duplicate client_nonce Idempotency Race with PID-Level Proof
# ----------------------------------------------------------------------------
echo "Running Test 2: Racing two simultaneous inserts with identical client_nonce using PID-level blocking proof..."

NONCE_RACE_SQL_A="
\set ON_ERROR_STOP on
SET application_name = '${APP_NAME_NONCE_A}';
BEGIN;
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Duplicate Nonce Hold A', '${TEST_NONCE_DUP}');
SELECT pg_sleep(8);
COMMIT;
"

NONCE_RACE_SQL_B="
\set ON_ERROR_STOP on
SET application_name = '${APP_NAME_NONCE_B}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Duplicate Nonce Attempt B', '${TEST_NONCE_DUP}');
"

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${NONCE_RACE_SQL_A}" > "${LOG_DIR}/nonce_1_out.log" 2>&1 &
PID_3=$!
PID_LIST+=("${PID_3}")

# Synchronize PID capture for Nonce Session A
NONCE_SESSION_A_PID=""
for i in {1..30}; do
  NONCE_SESSION_A_PID=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT pid FROM pg_stat_activity WHERE application_name = '${APP_NAME_NONCE_A}' AND state = 'active' LIMIT 1;
  " 2>/dev/null || echo "")
  if [ -n "${NONCE_SESSION_A_PID}" ] && [[ "${NONCE_SESSION_A_PID}" =~ ^[0-9]+$ ]]; then
    break
  fi
  sleep 0.1
done

if [ -z "${NONCE_SESSION_A_PID}" ] || ! [[ "${NONCE_SESSION_A_PID}" =~ ^[0-9]+$ ]]; then
  echo "CONCURRENCY_TEST_2_NOT_VERIFIED: Could not reliably discover active PostgreSQL backend PID for Nonce Session A."
  exit 1
fi
echo "Verified Active Backend PID for Nonce Session A: ${NONCE_SESSION_A_PID}"

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${NONCE_RACE_SQL_B}" > "${LOG_DIR}/nonce_2_out.log" 2>&1 &
PID_4=$!
PID_LIST+=("${PID_4}")

# Synchronize PID capture for Nonce Session B
NONCE_SESSION_B_PID=""
for i in {1..30}; do
  NONCE_SESSION_B_PID=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT pid FROM pg_stat_activity WHERE application_name = '${APP_NAME_NONCE_B}' AND state = 'active' LIMIT 1;
  " 2>/dev/null || echo "")
  if [ -n "${NONCE_SESSION_B_PID}" ] && [[ "${NONCE_SESSION_B_PID}" =~ ^[0-9]+$ ]]; then
    break
  fi
  sleep 0.1
done

if [ -z "${NONCE_SESSION_B_PID}" ] || ! [[ "${NONCE_SESSION_B_PID}" =~ ^[0-9]+$ ]]; then
  echo "CONCURRENCY_TEST_2_NOT_VERIFIED: Could not reliably discover active PostgreSQL backend PID for Nonce Session B."
  exit 1
fi
echo "Verified Active Backend PID for Nonce Session B: ${NONCE_SESSION_B_PID}"

# Deterministic PID-Level Observer Loop for Duplicate-Nonce Transaction/Unique Conflict
echo "Observing pg_blocking_pids() to verify Nonce Session B is blocked by Nonce Session A..."
NONCE_BLOCKED_CONFIRMED=0
for i in {1..30}; do
  NONCE_CHECK_BLOCKED=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT CASE 
      WHEN ${NONCE_SESSION_A_PID} = ANY(pg_blocking_pids(${NONCE_SESSION_B_PID})) AND EXISTS (
        SELECT 1 FROM pg_locks l_wait
        JOIN pg_locks l_hold ON l_hold.locktype = 'transactionid'
                             AND l_hold.objid = l_wait.objid
                             AND l_hold.granted = true
                             AND l_hold.pid = ${NONCE_SESSION_A_PID}
        WHERE l_wait.pid = ${NONCE_SESSION_B_PID}
          AND l_wait.granted = false
          AND l_wait.locktype = 'transactionid'
      ) THEN 1 
      ELSE 0 
    END;
  " 2>/dev/null || echo "0")

  if [ "${NONCE_CHECK_BLOCKED}" = "1" ]; then
    echo "Deterministically verified via pg_blocking_pids(${NONCE_SESSION_B_PID}) containing ${NONCE_SESSION_A_PID} and ungranted transactionid lock matching Session A."
    NONCE_BLOCKED_CONFIRMED=1
    break
  fi
  sleep 0.2
done

if [ "${NONCE_BLOCKED_CONFIRMED}" -eq 0 ]; then
  echo "CONCURRENCY_TEST_2_NOT_VERIFIED: pg_blocking_pids(${NONCE_SESSION_B_PID}) did not contain ${NONCE_SESSION_A_PID} within timeout."
  exit 1
fi

set +e
wait "${PID_3}"
EXIT_3=$?
wait "${PID_4}"
EXIT_4=$?
set -e

NONCE_OUT_1=$(cat "${LOG_DIR}/nonce_1_out.log")
NONCE_OUT_2=$(cat "${LOG_DIR}/nonce_2_out.log")

echo "Nonce Session 1 Exit: ${EXIT_3} | Output: ${NONCE_OUT_1}"
echo "Nonce Session 2 Exit: ${EXIT_4} | Output: ${NONCE_OUT_2}"

NONCE_SUCCESS_COUNT=0
UNIQUE_FAIL_COUNT=0
NONCE_UNEXPECTED_ERROR=0

check_nonce_result "${EXIT_3}" "${NONCE_OUT_1}"
check_nonce_result "${EXIT_4}" "${NONCE_OUT_2}"

echo "Test 2 Summary: Successes=${NONCE_SUCCESS_COUNT}, UniqueViolation(23505)=${UNIQUE_FAIL_COUNT}, UnexpectedErrors=${NONCE_UNEXPECTED_ERROR}"

if [ ${NONCE_UNEXPECTED_ERROR} -gt 0 ] || [ ${NONCE_SUCCESS_COUNT} -ne 1 ] || [ ${UNIQUE_FAIL_COUNT} -ne 1 ]; then
  echo "CONCURRENCY_TEST_2_FAILED: Expected exactly 1 success and 1 unique constraint violation (23505) with zero unexpected errors."
  exit 1
fi
echo "Test 2 PASSED: Unique index and trigger idempotency bypass correctly handled concurrent duplicate nonces with PID-level blocking proof."

echo "=== ALL TRUE CONCURRENCY TESTS PASSED SUCCESSFULLY ==="
