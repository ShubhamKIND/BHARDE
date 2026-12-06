# BHARDE Phase 5.7 — AI Studio + Supabase Cloud Verification Report

- **Run ID:** `45aa7191e99ba9e6dc8159a782e2328e`
- **Verdict:** **PASS**
- **Started At:** 2026-12-03T14:43:40.413Z
- **Finished At:** 2026-12-03T14:52:58.264Z

## 0. Prior Run Recovery & State Preservation

- **Recovered Run ID:** `747e6d7286ce3118ee41b712491f9af8`
- **Recovery Evidence File:** `artifacts/phase5_7/ai-studio-supabase/run-747e6d7286ce3118ee41b712491f9af8-recovery.json`
- **Remaining Stalled Sessions After Recovery:** 0
- **Remaining Advisory/Barrier Locks After Recovery:** 0
- **Preserved Migration Count:** 11

## 1. AI Studio Execution Capability

- **Node.js:** v22.23.5
- **pg Driver Installed:** true
- **Local Migration Count:** 12
- **DB Connection URL Configured:** true
- **Approved Test Project Ref Configured:** true
- **Isolated Test DB Confirmation Flag:** true

## 2. Target Database (Redacted)

- **Host:** `aws-0-ap-south-1.pooler.supabase.com`
- **Port:** `5432`
- **Database:** `postgres`
- **Project Ref:** `kofhqrljewzcplsmetdn`
- **SSL Enabled:** true (mode=require, rejectUnauthorized=false)

## 3. Supabase PostgreSQL Preflight

- **PostgreSQL:** PostgreSQL 17.12 on aarch64-unknown-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit
- **Current User:** `postgres` (rolsuper=false, rolbypassrls=true)
- **Concurrent Independent Connections Verified:** true
- **authenticated Role Switch & auth.uid() Verified:** true
- **SSL In Use:** true (TLSv1.3)

## 4. Migration Ledger & Definition Verification

- **Previously Applied (Preserved in Ledger):** 11
- **Newly Applied In This Run:** 1
- **RLS Enabled Tables:** 12
- **SECURITY DEFINER RPCs:** 7
- **Append-Only Ledger Triggers:** true
- **Anon Blocked / Authenticated Granted:** true

## 5. Pre-Suite Barrier Synchronization Validation

- **Status:** PASS
- **Distinct Concurrent PIDs:** 240900 vs 240874
- **Holder Row Locks on `phase5_7.barriers` While Waiting:** 0
- **Controller `waitUntilReached` Latency:** 3670ms
- **Controller `release` Latency:** 1247ms
- **Timeout & Cleanup Verified:** 2s timeout, 0 abandoned locks remaining

## 6. Newly Executed Concurrency & Integrity Scenarios (A–G)

| Scenario | Status | Details |
| --- | --- | --- |
| A | PASS | Verified on Supabase Cloud |
| B | PASS | Verified on Supabase Cloud |
| C | PASS | Verified on Supabase Cloud |
| D | PASS | Verified on Supabase Cloud |
| E | PASS | Verified on Supabase Cloud |
| F | PASS | Verified on Supabase Cloud |
| G | PASS | Verified on Supabase Cloud |

## 7. Approved Remediation Boundary Suites (RPC-001 .. RPC-004)

| Suite | Status | Details |
| --- | --- | --- |
| RPC-001 | PASS | All boundary assertions passed |
| RPC-002 | PASS | All boundary assertions passed |
| RPC-003 | PASS | All boundary assertions passed |
| RPC-004 | PASS | All boundary assertions passed |

## 8. Stage Timeline

- `2026-12-03T14:43:40.414Z` — **CAPABILITY_CHECK**
- `2026-12-03T14:43:40.428Z` — **TARGET_VALIDATION**
- `2026-12-03T14:43:40.429Z` — **PREFLIGHT**
- `2026-12-03T14:43:44.075Z` — **MIGRATE**
- `2026-12-03T14:44:04.039Z` — **VERIFY**
- `2026-12-03T14:44:16.821Z` — **BARRIER_VALIDATION**
- `2026-12-03T14:44:44.875Z` — **TEST_CONCURRENCY**
- `2026-12-03T14:49:08.350Z` — **TEST_BOUNDARIES**
- `2026-12-03T14:52:55.747Z` — **CLEANUP**
- `2026-12-03T14:52:58.263Z` — **REPORT**

