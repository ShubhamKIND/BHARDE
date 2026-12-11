# BHARDE Security Implementation Tracker

Last updated: 2026-12-11
Program scope: Batch 1 & Batch 3 Security Tightening (Dependency, Privacy, Profile, Storage & Payment Snapshot Security).

## Status Summary

| Finding ID | Title / Area | Batch / Scope | Status | Owner / Notes |
|---|---|---|---|---|
| FIND-02 | Hosted Google-only authentication | Batch 3 | UNVERIFIED (Hosted) / PASS (Code Hook) | Repository Google-only auth hook (`20261203000002`) verified; hosted Supabase Auth dashboard settings unverified without direct admin credentials. |
| FIND-03 | Production Supabase fail-closed fallback guard | Batch 1 | VERIFIED FIXED | Fails closed when `import.meta.env.PROD`, `Capacitor.isNativePlatform()`, `VITE_CAPACITOR_BUILD === 'true'`, or non-dev/test `MODE`. Built bundle excludes mock fallback branch. |
| FIND-04 | `tar` transitive dependency advisory (`tar@7.5.24`) | Batch 1 | OPEN RISK | Transitive build-time CLI dependency via `@capacitor/cli@8.6.3` (`"tar": "^7.5.3"`). No compatible `tar@8.x` upgrade path exists under `@capacitor/cli`; `tar` is not bundled into `dist/`. |
| FIND-05 | Payment recipient snapshot integrity & authorization | Batch 3 | PREPARED & VALIDATED (SQL Migration Pending Credential Deployment) | Tightened `rpc_report_payment` design and prepared migration `20261206000003`. Automated runner safeguard `forbiddenRefs` protects production project `kofhqrljewzcplsmetdn`; production deployment requires explicit direct database connection string and manual execution. |
| FIND-06 | Premature `pendingUpiIntent` clearing during payment recovery | Prior Fix | VERIFIED FIXED | Cleared only after durable save inside `withPaymentSubmissionLock`. |
| FIND-09 | Realistic test fixture data & secret scan | Batch 1 | VERIFIED FIXED | Synthetic fixtures used in tests; zero secrets found in repo scan. |
| FIND-10 | `public.profiles` data minimization (`phone`, `avatar_url`, grants) | Batch 3 | PASS (Effective Grants & RLS Verified) | Strict owner-only SELECT/UPDATE policies and column grants verified against migration definitions. |
| FIND-11 | Native bridge error sanitization & private QR Storage access | Batch 1 | VERIFIED FIXED (Code) / APPROVAL REQUIRED (TTL Policy) | Generic error sanitization and explicit column selection implemented; signed URL TTL remains `3600s`. |

---

## Detailed Records

### FIND-05 — Payment Recipient Snapshot Integrity (Batch 3 Tightening)
- **Root Cause**: Earlier implementation utilized `COALESCE(v_clean_upi_id, v_recipient_payment_details.upi_id)` in `rpc_report_payment`, allowing caller-supplied `p_recipient_upi_id` parameters to take precedence over the verified recipient's saved profile `upi_id`.
- **Secure Design**:
  - Eliminated caller-supplied `p_recipient_upi_id` parameter from `rpc_report_payment`.
  - Enforced exclusive server-side derivation of `recipient_upi_id_snapshot` and `recipient_qr_path_snapshot` from the verified `public.user_payment_details` table of the authoritative recipient (`v_recipient.user_id`).
  - Preserved cash and manual UPI reporting workflows, member authorization, idempotency, and append-only ledger rules.
- **Prepared-Only Migration**: Created `supabase/migrations/20261206000003_v1_payment_recipient_snapshot_security.sql` as a prepared-only forward migration (not applied or executed against production).
- **Test Results**: Updated `src/lib/__tests__/paymentSnapshotIntegrity.test.ts` to verify server-authoritative snapshot derivation and prevention of caller overrides. All 616 tests across 48 suites passed successfully.
