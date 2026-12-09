# BHARDE Six-Race Concurrency Verification Report

- **Run ID:** `6612796f2e46490c7430eb60`
- **Verdict:** **PASS**
- **Started At:** 2026-12-09T10:36:11.752Z
- **Finished At:** 2026-12-09T10:38:09.365Z

## Target Verification (Redacted)

- **Env Source:** `dev-server-environ:BHARDE_C7_TEST_DATABASE_URL`
- **Project Ref:** `kofundhejbubpvspllhf`
- **Host:** `aws-1-ap-southeast-1.pooler.supabase.com`
- **Port:** `5432`
- **Database:** `postgres`
- **PostgreSQL:** PostgreSQL 17.12 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit
- **TLS Encrypted Client Stream:** true (TLSv1.3)
- **Concurrent Connections Verified:** true
- **Authenticated Role Switch Verified:** true

## Pre-Suite Barrier Validation

- **Status:** PASS
- **Holder vs Worker PIDs:** 311009 vs 311010
- **Wait Reached / Release Latency:** 2192ms / 682ms
- **Abandoned Locks Remaining:** 0

## Six-Race Execution Results

| # | Case | Winner PID | Loser PID | Lock/Blocker | Winner | Loser | Final State | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Confirmation wins against rejection (rpc_confirm_payment vs rpc_reject_payment) | 311028 | 311029 | Lock/advisory blockers=[311028] | exit=0 | exit=1 (P0409) | ride=ACTIVE stl=CONFIRMED alloc=CONFIRMED sum=0 | PASS |
| 2 | Rejection wins against confirmation (rpc_reject_payment vs rpc_confirm_payment) | 311028 | 311031 | Lock/advisory blockers=[311028] | exit=0 | exit=1 (P0409) | ride=ACTIVE stl=REJECTED alloc=RELEASED sum=0 | PASS |
| 3 | Confirmation wins against ride cancellation (rpc_confirm_payment vs rpc_cancel_ride) | 311031 | 311024 | Lock/advisory blockers=[311031] | exit=0 | exit=0 | ride=CANCELLED stl=CONFIRMED alloc=CONFIRMED sum=0 | PASS |
| 4 | Ride cancellation wins against confirmation (rpc_cancel_ride vs rpc_confirm_payment) | 311024 | 311029 | Lock/advisory blockers=[311024] | exit=0 | exit=1 (P0409) | ride=CANCELLED stl=REJECTED alloc=RELEASED sum=0 | PASS |
| 5 | Rejection wins against ride cancellation (rpc_reject_payment vs rpc_cancel_ride) | 311024 | 311027 | Lock/advisory blockers=[311024] | exit=0 | exit=0 | ride=CANCELLED stl=REJECTED alloc=RELEASED sum=0 | PASS |
| 6 | Ride cancellation wins against rejection (rpc_cancel_ride vs rpc_reject_payment) | 311024 | 311028 | Lock/advisory blockers=[311024] | exit=0 | exit=1 (P0409) | ride=CANCELLED stl=REJECTED alloc=RELEASED sum=0 | PASS |

## Post-Cleanup Verification

- **Clean:** true
- **Remaining p57 Triggers:** 0
- **phase5_7 Schema Exists:** false
- **Remaining Test Sessions:** 0
- **Remaining In-Progress Claims:** 0

