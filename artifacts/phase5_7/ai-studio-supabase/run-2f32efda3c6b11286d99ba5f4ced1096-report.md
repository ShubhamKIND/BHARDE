# BHARDE Phase 5.7 — AI Studio + Supabase Cloud Verification Report

- **Run ID:** `2f32efda3c6b11286d99ba5f4ced1096`
- **Verdict:** **FAIL**
- **Started At:** 2026-12-01T19:11:47.668Z
- **Finished At:** 2026-12-01T19:19:33.643Z

## 0. Prior Run Recovery & State Preservation

- **Recovered Run ID:** `747e6d7286ce3118ee41b712491f9af8`
- **Recovery Evidence File:** `artifacts/phase5_7/ai-studio-supabase/run-747e6d7286ce3118ee41b712491f9af8-recovery.json`
- **Remaining Stalled Sessions After Recovery:** 0
- **Remaining Advisory/Barrier Locks After Recovery:** 0
- **Preserved Migration Count:** 11

## 1. AI Studio Execution Capability

- **Node.js:** v22.23.5
- **pg Driver Installed:** true
- **Local Migration Count:** 11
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
- **Newly Applied In This Run:** 0
- **RLS Enabled Tables:** 12
- **SECURITY DEFINER RPCs:** 7
- **Append-Only Ledger Triggers:** true
- **Anon Blocked / Authenticated Granted:** true

## 5. Pre-Suite Barrier Synchronization Validation

- **Status:** PASS
- **Distinct Concurrent PIDs:** 39008 vs 39011
- **Holder Row Locks on `phase5_7.barriers` While Waiting:** 0
- **Controller `waitUntilReached` Latency:** 3791ms
- **Controller `release` Latency:** 1252ms
- **Timeout & Cleanup Verified:** 2s timeout, 0 abandoned locks remaining

## 6. Newly Executed Concurrency & Integrity Scenarios (A–G)

| Scenario | Status | Details |
| --- | --- | --- |
| A | FAIL | Cannot convert undefined to a BigInt |
| B | PASS | Verified on Supabase Cloud |
| C | PASS | Verified on Supabase Cloud |
| D | PASS | Verified on Supabase Cloud |
| E | PASS | Verified on Supabase Cloud |
| F | FAIL | Observer query failed: column "a" does not exist |
| G | FAIL | G ledger count: expected 3, got 1655 |

## 7. Approved Remediation Boundary Suites (RPC-001 .. RPC-004)

| Suite | Status | Details |
| --- | --- | --- |
| RPC-001 | PASS | All boundary assertions passed |
| RPC-002 | FAIL | RPC-002 failed to seed legacy pending refund: cannot insert multiple commands into a prepared statement |
| RPC-003 | PASS | All boundary assertions passed |
| RPC-004 | PASS | All boundary assertions passed |

## 8. Stage Timeline

- `2026-12-01T19:11:47.668Z` — **CAPABILITY_CHECK**
- `2026-12-01T19:11:47.677Z` — **TARGET_VALIDATION**
- `2026-12-01T19:11:47.678Z` — **PREFLIGHT**
- `2026-12-01T19:11:51.000Z` — **MIGRATE**
- `2026-12-01T19:12:07.208Z` — **VERIFY**
- `2026-12-01T19:12:19.721Z` — **BARRIER_VALIDATION**
- `2026-12-01T19:12:47.588Z` — **TEST_CONCURRENCY**
- `2026-12-01T19:16:16.241Z` — **TEST_BOUNDARIES**
- `2026-12-01T19:19:31.026Z` — **CLEANUP**
- `2026-12-01T19:19:33.643Z` — **REPORT**

