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
#   - Strict target restriction allowing only exact direct host (kofundhejbubpvspllhf.supabase.co)
#     or pooler host (*.pooler.supabase.com) with exact username (postgres.kofundhejbubpvspllhf).
#   - Never prints DATABASE_URL, password, or credentials.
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
# 1. Credential-Safe Connection-Target Verification
# ----------------------------------------------------------------------------
if [[ ! "${DATABASE_URL}" =~ ^postgres(ql)?:// ]]; then
  echo "FATAL ERROR: Target database host is not authorized."
  exit 1
fi

DB_USERINFO_PART=$(echo "${DATABASE_URL}" | sed -E 's#^postgres(ql)?://([^@]+)@.+$#\2#' || true)
DB_USER_PART=$(echo "${DB_USERINFO_PART}" | cut -d':' -f1 || true)
DB_HOST_PART=$(echo "${DATABASE_URL}" | sed -E 's#^postgres(ql)?://([^@]+@)?([^:/]+).*$#\3#' || true)

# Validate that DB_HOST_PART is a valid hostname/domain/IP and does not contain protocol specifiers
HOSTNAME_REGEX="^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$|^localhost$|^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$"
if [ -z "${DB_HOST_PART}" ] || [[ ! "${DB_HOST_PART}" =~ ${HOSTNAME_REGEX} ]] || echo "${DB_HOST_PART}" | grep -q "://"; then
  echo "FATAL ERROR: Target database host is not authorized."
  exit 1
fi

# Strict Production Guard: Reject production project reference in hostname or username
if echo "${DB_HOST_PART}" | grep -qi "kofhqrljewzcplsmetdn" || echo "${DB_USER_PART}" | grep -qi "kofhqrljewzcplsmetdn"; then
  echo "FATAL ERROR: Production Supabase project reference detected!"
  echo "This test harness refuses to execute against production."
  exit 1
fi

# Target verification: Must be authorized project kofundhejbubpvspllhf
IS_AUTHORIZED_DISPOSABLE=0

# Direct connection: username may be postgres (or empty); hostname must be exactly kofundhejbubpvspllhf.supabase.co
if [ "${DB_HOST_PART}" = "kofundhejbubpvspllhf.supabase.co" ]; then
  if [ -z "${DB_USER_PART}" ] || [ "${DB_USER_PART}" = "postgres" ]; then
    IS_AUTHORIZED_DISPOSABLE=1
  fi
fi

# Pooler connection: username must be exactly postgres.kofundhejbubpvspllhf; hostname must end in .pooler.supabase.com
if [[ "${DB_HOST_PART}" == *.pooler.supabase.com ]] && [ "${DB_USER_PART}" = "postgres.kofundhejbubpvspllhf" ]; then
  IS_AUTHORIZED_DISPOSABLE=1
fi

if [ "${IS_AUTHORIZED_DISPOSABLE}" -eq 0 ]; then
  echo "FATAL ERROR: Target database host is not authorized."
  exit 1
fi

# Track disposable fixture identifiers for cleanup trap
TEST_USER_ID=""
TEST_GROUP_ID=""
TEST_MEMBER_ID=""
TEST_GROUP_ID_NONCE=""
TEST_MEMBER_ID_NONCE=""
TEST_NONCE_DUP=""
CLEANUP_RUN=0
UUID_REGEX="^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

# Unique per-run namespace for session application names
RUN_ID=$(date +%s%N)_$RANDOM
APP_NAME_A="bharde_${RUN_ID}_a"
APP_NAME_B="bharde_${RUN_ID}_b"
APP_NAME_NONCE_A="bharde_${RUN_ID}_nonce_a"
APP_NAME_NONCE_B="bharde_${RUN_ID}_nonce_b"

# Unique temporary directory for process logs
LOG_DIR=$(mktemp -d)
PID_LIST=()

remove_pid() {
  local target_pid="$1"
  local updated_pids=()
  local pid
  if [ ${#PID_LIST[@]} -gt 0 ]; then
    for pid in "${PID_LIST[@]}"; do
      if [ -n "${pid}" ] && [ "${pid}" != "${target_pid}" ]; then
        updated_pids+=("${pid}")
      fi
    done
  fi
  if [ ${#updated_pids[@]} -gt 0 ]; then
    PID_LIST=("${updated_pids[@]}")
  else
    PID_LIST=()
  fi
}

run_psql_bg() {
  local app_name="$1"
  local sql="$2"
  local out_log="$3"
  local exit_file="$4"
  (
    set +e
    PGAPPNAME="${app_name}" psql "${DATABASE_URL}" -v VERBOSITY=verbose -v ON_ERROR_STOP=1 -c "${sql}" > "${out_log}" 2>&1 &
    local inner_pid=$!
    trap 'kill "${inner_pid}" > /dev/null 2>&1 || true; wait "${inner_pid}" > /dev/null 2>&1 || true; exit 143' TERM INT
    wait "${inner_pid}"
    local rc=$?
    printf '%s\n' "${rc}" > "${exit_file}"
    exit "${rc}"
  ) &
}

is_bg_running() {
  local pid="$1"
  local exit_file="$2"
  if [ -f "${exit_file}" ]; then
    return 1
  fi
  if ! kill -0 "${pid}" > /dev/null 2>&1; then
    return 1
  fi
  if command -v ps > /dev/null 2>&1; then
    local pstat
    pstat=$(ps -p "${pid}" -o stat= 2>/dev/null | tr -d '[:space:]' || true)
    if [ -z "${pstat}" ] || [[ "${pstat}" == Z* ]]; then
      return 1
    fi
  fi
  return 0
}

DISCOVERED_BACKEND_PID=""

discover_session_pid() {
  local label="$1"
  local fail_prefix="$2"
  local app_name="$3"
  local bg_pid="$4"
  local out_log="$5"
  local exit_file="$6"
  local obs_err_file="$7"

  DISCOVERED_BACKEND_PID=""
  local last_obs_err=""
  local i

  : > "${obs_err_file}"

  for i in {1..30}; do
    local query_out=""
    local query_rc=0
    set +e
    query_out=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
      SELECT pid FROM pg_stat_activity WHERE application_name = '${app_name}' AND state = 'active' LIMIT 1;
    " 2>"${obs_err_file}")
    query_rc=$?
    set -e

    if [ "${query_rc}" -eq 0 ]; then
      local candidate_pid
      candidate_pid=$(printf '%s' "${query_out}" | tr -d '[:space:]')
      if [ -n "${candidate_pid}" ] && [[ "${candidate_pid}" =~ ^[0-9]+$ ]]; then
        DISCOVERED_BACKEND_PID="${candidate_pid}"
        return 0
      fi
    else
      last_obs_err=$(cat "${obs_err_file}" 2>/dev/null || true)
    fi

    # Stop unnecessary polling if the background psql child has already exited
    if ! is_bg_running "${bg_pid}" "${exit_file}"; then
      break
    fi

    sleep 0.1
  done

  echo "${fail_prefix}: Could not reliably discover active PostgreSQL backend PID for ${label}." >&2

  if ! is_bg_running "${bg_pid}" "${exit_file}"; then
    local child_exit=0
    set +e
    wait "${bg_pid}"
    child_exit=$?
    set -e
    remove_pid "${bg_pid}"
    if [ -f "${exit_file}" ]; then
      local recorded_exit
      recorded_exit=$(tr -d '[:space:]' < "${exit_file}" 2>/dev/null || true)
      if [[ "${recorded_exit}" =~ ^[0-9]+$ ]]; then
        child_exit="${recorded_exit}"
      fi
    fi
    echo "Diagnostic (${label}): Background process EXITED before PID discovery (exit status: ${child_exit})." >&2
  else
    echo "Diagnostic (${label}): Background process STILL_RUNNING (PID ${bg_pid}; will be terminated by cleanup)." >&2
  fi

  echo "Diagnostic (${label} session log):" >&2
  if [ -s "${out_log}" ]; then
    cat "${out_log}" >&2
  else
    echo "<empty>" >&2
  fi

  echo "Diagnostic (${label} latest observer error):" >&2
  if [ -n "${last_obs_err}" ]; then
    printf '%s\n' "${last_obs_err}" >&2
  else
    echo "<none — observer pg_stat_activity queries succeeded with 0 matching active rows>" >&2
  fi

  return 1
}

cleanup() {
  local exit_code=$?
  if [ "${CLEANUP_RUN}" -eq 1 ]; then
    return
  fi
  CLEANUP_RUN=1

  # Terminate and wait for any active child background processes still running
  if [ ${#PID_LIST[@]} -gt 0 ]; then
    for pid in "${PID_LIST[@]}"; do
      if kill -0 "${pid}" > /dev/null 2>&1; then
        kill "${pid}" > /dev/null 2>&1 || true
        wait "${pid}" > /dev/null 2>&1 || true
      fi
    done
    PID_LIST=()
  fi

  # Clean up temporary log directory
  rm -rf "${LOG_DIR}" > /dev/null 2>&1 || true

  if [[ "${TEST_USER_ID}" =~ ${UUID_REGEX} ]] && { [[ "${TEST_GROUP_ID}" =~ ${UUID_REGEX} ]] || [[ "${TEST_GROUP_ID_NONCE}" =~ ${UUID_REGEX} ]]; }; then
    local cleanup_group_ids=()
    if [[ "${TEST_GROUP_ID}" =~ ${UUID_REGEX} ]]; then
      cleanup_group_ids+=("'${TEST_GROUP_ID}'")
    fi
    if [[ "${TEST_GROUP_ID_NONCE}" =~ ${UUID_REGEX} ]]; then
      cleanup_group_ids+=("'${TEST_GROUP_ID_NONCE}'")
    fi
    local group_in_clause
    group_in_clause=$(IFS=','; echo "${cleanup_group_ids[*]}")

    echo "Running cleanup for disposable test fixture (Groups: ${TEST_GROUP_ID:-none}, ${TEST_GROUP_ID_NONCE:-none}, User: ${TEST_USER_ID})..."
    local cleanup_sql="
    BEGIN;
    ALTER TABLE public.group_messages DISABLE TRIGGER trg_group_messages_immutable;
    DELETE FROM public.group_messages WHERE group_id IN (${group_in_clause});
    ALTER TABLE public.group_messages ENABLE TRIGGER trg_group_messages_immutable;
    DELETE FROM public.group_members WHERE group_id IN (${group_in_clause});
    DELETE FROM public.groups WHERE id IN (${group_in_clause});
    DELETE FROM public.profiles WHERE id = '${TEST_USER_ID}';
    DELETE FROM auth.users WHERE id = '${TEST_USER_ID}';
    COMMIT;
    "
    if printf '%s\n' "${cleanup_sql}" | psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 > /dev/null 2>&1; then
      echo "Cleanup completed."
    else
      echo "WARNING: Disposable test fixture cleanup failed; disposable test fixtures may remain (Groups: ${TEST_GROUP_ID:-none}, ${TEST_GROUP_ID_NONCE:-none}, User: ${TEST_USER_ID})." >&2
    fi
  fi

  exit "${exit_code}"
}

trap cleanup EXIT INT TERM

echo "=== BHARDE Phase C7: True Concurrency & PID-Level Lock-Wait Test Harness ==="
echo "Target Database: [Verified safe — production rejected, target is authorized direct or pooler disposable project]"

# Verify connected database identity prior to creating any fixtures.
# Note: current_database and current_user verify the database and role only;
# the strict URL-based project-reference guard above remains mandatory.
IDENTITY_CHECK=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "SELECT current_database() || '|' || current_user || '|' || current_setting('server_version');" || echo "FAILED")
if [ -z "${IDENTITY_CHECK}" ] || [ "${IDENTITY_CHECK}" = "FAILED" ]; then
  echo "FATAL ERROR: Failed to connect to target database to verify identity."
  exit 1
fi

CONNECTED_DB=""
CONNECTED_ROLE=""
CONNECTED_PG_VERSION=""
IFS='|' read -r CONNECTED_DB CONNECTED_ROLE CONNECTED_PG_VERSION <<< "${IDENTITY_CHECK}"
if [ "${CONNECTED_DB}" != "postgres" ] || [ "${CONNECTED_ROLE}" != "postgres" ] || [ -z "${CONNECTED_PG_VERSION}" ]; then
  echo "FATAL ERROR: Connected database identity mismatch (expected database 'postgres' and role 'postgres')."
  exit 1
fi
echo "Database Connection Verified: Active database '${CONNECTED_DB}', role '${CONNECTED_ROLE}', PostgreSQL ${CONNECTED_PG_VERSION}."

# Test Setup: Create disposable test user, groups, and memberships
SETUP_SQL="
BEGIN;
CREATE TEMP TABLE test_state (
  user_id uuid DEFAULT gen_random_uuid(),
  group_id uuid DEFAULT gen_random_uuid(),
  member_id uuid DEFAULT gen_random_uuid(),
  group_id_nonce uuid DEFAULT gen_random_uuid(),
  member_id_nonce uuid DEFAULT gen_random_uuid(),
  nonce_duplicate uuid DEFAULT gen_random_uuid()
);
INSERT INTO test_state DEFAULT VALUES;
SELECT user_id || '|' || group_id || '|' || member_id || '|' || group_id_nonce || '|' || member_id_nonce || '|' || nonce_duplicate FROM test_state;
"

echo "Setting up disposable test fixture..."
FIXTURE_INFO=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "${SETUP_SQL}" | tail -n 1)
IFS='|' read -r TEST_USER_ID TEST_GROUP_ID TEST_MEMBER_ID TEST_GROUP_ID_NONCE TEST_MEMBER_ID_NONCE TEST_NONCE_DUP <<< "${FIXTURE_INFO}"

# Strict UUID validation for all 6 generated fixture identifiers
if [[ ! "${TEST_USER_ID}" =~ ${UUID_REGEX} ]] || \
   [[ ! "${TEST_GROUP_ID}" =~ ${UUID_REGEX} ]] || \
   [[ ! "${TEST_MEMBER_ID}" =~ ${UUID_REGEX} ]] || \
   [[ ! "${TEST_GROUP_ID_NONCE}" =~ ${UUID_REGEX} ]] || \
   [[ ! "${TEST_MEMBER_ID_NONCE}" =~ ${UUID_REGEX} ]] || \
   [[ ! "${TEST_NONCE_DUP}" =~ ${UUID_REGEX} ]]; then
  echo "FATAL ERROR: Generated fixture identifiers are not valid UUIDs."
  exit 1
fi

echo "Disposable Test User: ${TEST_USER_ID}"
echo "Disposable Test Group: ${TEST_GROUP_ID}"
echo "Disposable Test Group (Nonce): ${TEST_GROUP_ID_NONCE}"

# Seed auth.users, profiles, groups, memberships, and 19 messages sequentially in both groups
SEED_SQL="
INSERT INTO auth.users (id, email)
VALUES ('${TEST_USER_ID}', 'concurrency_test_' || '${TEST_USER_ID}' || '@example.com');

INSERT INTO public.profiles (id, display_name)
VALUES ('${TEST_USER_ID}', 'Concurrency User')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.groups (id, name, created_by)
VALUES 
  ('${TEST_GROUP_ID}', 'Concurrency Group', '${TEST_USER_ID}'),
  ('${TEST_GROUP_ID_NONCE}', 'Concurrency Nonce Group', '${TEST_USER_ID}');

INSERT INTO public.group_members (id, group_id, user_id, display_name)
VALUES 
  ('${TEST_MEMBER_ID}', '${TEST_GROUP_ID}', '${TEST_USER_ID}', 'Concurrency User'),
  ('${TEST_MEMBER_ID_NONCE}', '${TEST_GROUP_ID_NONCE}', '${TEST_USER_ID}', 'Concurrency User');

-- Seed 19 messages in Group 1 and 19 messages in Nonce Group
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

  FOR i IN 1..19 LOOP
    INSERT INTO public.group_messages (group_id, body, client_nonce)
    VALUES ('${TEST_GROUP_ID_NONCE}', 'Nonce seed message ' || i, gen_random_uuid());
  END LOOP;
END;
\$\$;
"

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "${SEED_SQL}" > /dev/null
echo "Successfully seeded auth user, profile, two groups, memberships, and 19 messages in each group."

# ----------------------------------------------------------------------------
# Test 1: Rate Limit PID-Level Concurrency Proof & Exact Advisory Key Matching
# ----------------------------------------------------------------------------
echo "Running Test 1: Exact advisory-key matching & rate limit race..."

RACE_SQL_A="
BEGIN;
SET application_name = '${APP_NAME_A}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Barrier Message A (20th)', gen_random_uuid());
SELECT pg_sleep(8);
COMMIT;
"

RACE_SQL_B="
BEGIN;
SET application_name = '${APP_NAME_B}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID}', 'Barrier Message B (21st overflow)', gen_random_uuid());
COMMIT;
"

# Launch Session A in background with PGAPPNAME, verbose error reporting, and ON_ERROR_STOP
run_psql_bg "${APP_NAME_A}" "${RACE_SQL_A}" "${LOG_DIR}/race_1_out.log" "${LOG_DIR}/race_1.exit"
PID_1=$!
PID_LIST+=("${PID_1}")

# Synchronize PID capture: Wait until Session A appears in pg_stat_activity with unique application_name
discover_session_pid "Session A" "CONCURRENCY_TEST_1_NOT_VERIFIED" "${APP_NAME_A}" "${PID_1}" "${LOG_DIR}/race_1_out.log" "${LOG_DIR}/race_1.exit" "${LOG_DIR}/race_1_obs.err" || exit 1
SESSION_A_PID="${DISCOVERED_BACKEND_PID}"
echo "Verified Active Backend PID for Session A: ${SESSION_A_PID}"

# Launch Session B in background with PGAPPNAME, verbose error reporting, and ON_ERROR_STOP
run_psql_bg "${APP_NAME_B}" "${RACE_SQL_B}" "${LOG_DIR}/race_2_out.log" "${LOG_DIR}/race_2.exit"
PID_2=$!
PID_LIST+=("${PID_2}")

# Synchronize PID capture for Session B
discover_session_pid "Session B" "CONCURRENCY_TEST_1_NOT_VERIFIED" "${APP_NAME_B}" "${PID_2}" "${LOG_DIR}/race_2_out.log" "${LOG_DIR}/race_2.exit" "${LOG_DIR}/race_2_obs.err" || exit 1
SESSION_B_PID="${DISCOVERED_BACKEND_PID}"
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
          AND classid = ((${EXACT_ADVISORY_KEY}::bigint >> 32) & 4294967295)::oid
          AND objid = (${EXACT_ADVISORY_KEY}::bigint & 4294967295)::oid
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

# Wait for background processes to finish and remove each PID from tracking immediately
set +e
wait "${PID_1}"
EXIT_1=$?
remove_pid "${PID_1}"
wait "${PID_2}"
EXIT_2=$?
remove_pid "${PID_2}"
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
# Test 2: Duplicate client_nonce Idempotency Race with PID-Level Advisory Proof
# ----------------------------------------------------------------------------
echo "Running Test 2: Racing two simultaneous inserts with identical client_nonce using PID-level advisory blocking proof..."

NONCE_RACE_SQL_A="
BEGIN;
SET application_name = '${APP_NAME_NONCE_A}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID_NONCE}', 'Duplicate Nonce Hold A', '${TEST_NONCE_DUP}');
SELECT pg_sleep(8);
COMMIT;
"

NONCE_RACE_SQL_B="
BEGIN;
SET application_name = '${APP_NAME_NONCE_B}';
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '${TEST_USER_ID}', true);
INSERT INTO public.group_messages (group_id, body, client_nonce)
VALUES ('${TEST_GROUP_ID_NONCE}', 'Duplicate Nonce Attempt B', '${TEST_NONCE_DUP}');
COMMIT;
"

# Launch Nonce Session A in background with PGAPPNAME, verbose error reporting, and ON_ERROR_STOP
run_psql_bg "${APP_NAME_NONCE_A}" "${NONCE_RACE_SQL_A}" "${LOG_DIR}/nonce_1_out.log" "${LOG_DIR}/nonce_1.exit"
PID_3=$!
PID_LIST+=("${PID_3}")

# Synchronize PID capture for Nonce Session A
discover_session_pid "Nonce Session A" "CONCURRENCY_TEST_2_NOT_VERIFIED" "${APP_NAME_NONCE_A}" "${PID_3}" "${LOG_DIR}/nonce_1_out.log" "${LOG_DIR}/nonce_1.exit" "${LOG_DIR}/nonce_1_obs.err" || exit 1
NONCE_SESSION_A_PID="${DISCOVERED_BACKEND_PID}"
echo "Verified Active Backend PID for Nonce Session A: ${NONCE_SESSION_A_PID}"

# Launch Nonce Session B in background with PGAPPNAME, verbose error reporting, and ON_ERROR_STOP
run_psql_bg "${APP_NAME_NONCE_B}" "${NONCE_RACE_SQL_B}" "${LOG_DIR}/nonce_2_out.log" "${LOG_DIR}/nonce_2.exit"
PID_4=$!
PID_LIST+=("${PID_4}")

# Synchronize PID capture for Nonce Session B
discover_session_pid "Nonce Session B" "CONCURRENCY_TEST_2_NOT_VERIFIED" "${APP_NAME_NONCE_B}" "${PID_4}" "${LOG_DIR}/nonce_2_out.log" "${LOG_DIR}/nonce_2.exit" "${LOG_DIR}/nonce_2_obs.err" || exit 1
NONCE_SESSION_B_PID="${DISCOVERED_BACKEND_PID}"
echo "Verified Active Backend PID for Nonce Session B: ${NONCE_SESSION_B_PID}"

# Compute exact migration advisory lock key bigint and split into classid/objid for Test 2
EXACT_ADVISORY_KEY_NONCE=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
  SELECT hashtextextended('chat_rate:' || '${TEST_GROUP_ID_NONCE}' || ':' || '${TEST_USER_ID}', 0);
" 2>/dev/null || echo "0")

if [ "${EXACT_ADVISORY_KEY_NONCE}" = "0" ] || [ -z "${EXACT_ADVISORY_KEY_NONCE}" ]; then
  echo "CONCURRENCY_TEST_2_NOT_VERIFIED: Failed to compute exact advisory lock key for Test 2."
  exit 1
fi

echo "Computed Nonce Advisory Lock Key: ${EXACT_ADVISORY_KEY_NONCE}"

# Deterministic Exact Advisory Key Lock-Wait Observer Loop for Test 2
echo "Observing pg_blocking_pids() and pg_locks classid/objid to verify Nonce Session B is blocked by Session A on exact advisory lock..."
NONCE_BLOCKED_CONFIRMED=0
for i in {1..30}; do
  NONCE_CHECK_BLOCKED=$(psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -t -A -c "
    SELECT CASE 
      WHEN ${NONCE_SESSION_A_PID} = ANY(pg_blocking_pids(${NONCE_SESSION_B_PID})) AND EXISTS (
        SELECT 1 FROM pg_locks 
        WHERE pid = ${NONCE_SESSION_B_PID} 
          AND granted = false 
          AND locktype = 'advisory'
          AND classid = ((${EXACT_ADVISORY_KEY_NONCE}::bigint >> 32) & 4294967295)::oid
          AND objid = (${EXACT_ADVISORY_KEY_NONCE}::bigint & 4294967295)::oid
          AND objsubid = 1
      ) THEN 1 
      ELSE 0 
    END;
  " 2>/dev/null || echo "0")

  if [ "${NONCE_CHECK_BLOCKED}" = "1" ]; then
    echo "Deterministically verified: Nonce Session B (${NONCE_SESSION_B_PID}) is blocked by Session A (${NONCE_SESSION_A_PID}) on exact advisory key classid/objid."
    NONCE_BLOCKED_CONFIRMED=1
    break
  fi
  sleep 0.2
done

if [ "${NONCE_BLOCKED_CONFIRMED}" -eq 0 ]; then
  echo "CONCURRENCY_TEST_2_NOT_VERIFIED: Exact advisory lock blocking relationship between ${NONCE_SESSION_A_PID} and ${NONCE_SESSION_B_PID} was not observed within timeout."
  exit 1
fi

set +e
wait "${PID_3}"
EXIT_3=$?
remove_pid "${PID_3}"
wait "${PID_4}"
EXIT_4=$?
remove_pid "${PID_4}"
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
