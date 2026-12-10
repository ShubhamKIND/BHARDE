# BHARDE Security Implementation Tracker

Last updated: 2026-12-10
Program scope: Batch 1 (Dependency, Privacy, Profile & Storage Security) + Reverification of prior approved fixes.

## Status Summary

| Finding ID | Title / Area | Batch / Scope | Status | Owner / Notes |
|---|---|---|---|---|
| FIND-03 | Production Supabase fail-closed fallback guard | Prior Fix + Batch 1 Reverification | VERIFIED FIXED | Fails closed when `import.meta.env.PROD`, `Capacitor.isNativePlatform()`, `VITE_CAPACITOR_BUILD === 'true'`, or non-dev/test `MODE`. Built bundle excludes mock fallback branch. |
| FIND-04 | `tar` transitive dependency advisory (`tar@7.5.24`) | Batch 1 | OPEN RISK | Transitive build-time CLI dependency via `@capacitor/cli@8.6.3` (`"tar": "^7.5.3"`). No compatible `tar@8.x` upgrade path exists under `@capacitor/cli`; `tar` is not bundled into `dist/`. |
| FIND-06 | Premature `pendingUpiIntent` clearing during payment recovery | Prior Fix | VERIFIED FIXED | Cleared only after durable save inside `withPaymentSubmissionLock`. |
| FIND-09 | Realistic test fixture data & secret scan | Prior Fix + Batch 1 Reverification | VERIFIED FIXED | `TwoAccountUpiVerification.test.tsx` uses synthetic fixtures (`recipient-one@exampleupi`, `storage.example.test`, `Sample Commuter Group`, `Member One`, `Member Two`). Zero secrets found in repo scan. Note: `GoogleAuthScreen.test.tsx` and `LinkedAccounts.test.tsx` retain non-secret project hostname URLs; `RecordPaymentModal.test.tsx` retains placeholder `pushpa@okhdfcbank`/`pushpa@ybl` handles. |
| FIND-10 | `public.profiles` data minimization (`phone`, `avatar_url`, grants) | Batch 1 | VERIFIED FIXED (Client) / APPROVAL REQUIRED (SQL) | Client queries in `AuthContext.tsx` and `ProfileScreen.tsx` select only `id, display_name, created_at, updated_at`; `Profile` type excludes `phone` and `avatar_url`. DB grant/policy tightening requires explicit migration approval. |
| FIND-11 | Native bridge error sanitization & private QR Storage access | Prior Fix + Batch 1 | VERIFIED FIXED (Code) / APPROVAL REQUIRED (TTL Policy) | `UpiChooserPlugin.java` returns generic `LAUNCH_FAILED` error; `src/utils/upi.ts` maps plugin error codes (`INVALID_URI`, `NO_UPI_APP`, `LAUNCH_FAILED`) cleanly; `paymentDetailsService.ts` uses explicit columns and sanitized errors. Signed URL TTL remains `3600s`; shrinking TTL + `<img>` refresh fallback requires approval. |

---

## Detailed Records

### FIND-03 — Production Supabase Fail-Closed Fallback
- **Files**: `src/lib/supabase.ts`, `src/lib/__tests__/supabaseFailClosed.test.ts`
- **Verification**:
  - `shouldAllowMockSupabaseFallback` returns `false` for `isProd`, `isNative`, `capacitorBuild`, or modes outside `development`/`test`.
  - `createSingletonSupabaseClient` calls `createSupabaseClient({ url, anonKey })` (throwing explicit config error) when production or native env vars are missing.
  - Production `vite build` output verified free of `[AI Studio] Supabase env vars not configured` mock branch via dead-code elimination on `import.meta.env.PROD`.

### FIND-04 — `tar@7.5.24` Transitive Dependency
- **Dependency Path**: `@capacitor/cli@8.6.3` -> `tar@7.5.24` (`"tar": "^7.5.3"`).
- **Bundle Check**: `tar` is NOT present in `dist/` production bundle; only invoked by Capacitor build CLI tooling.
- **Why Not Upgraded**: `@capacitor/cli@8.6.3` is latest `8.x` (even `@capacitor/cli@9.1.1` requires `"tar": "^7.5.3"`). Patched `tar >=8.0.2` is a major semver bump not compatible without an override. Kept untouched per strict dependency rules.
- **Action**: Monitor `@capacitor/cli` upstream releases for `tar >=8.0.2` support; ensure `@capacitor/cli` build commands only run against trusted local Capacitor project directories.

### FIND-09 — Test Fixture Hygiene & Repo Secret Scan
- **Files**: `src/components/__tests__/TwoAccountUpiVerification.test.tsx`
- **Verification**:
  - Confirmed zero private keys, service-role keys, API secrets, or live JWTs in `src/`, `android/`, `scripts/`, `supabase/`, `index.html`, `vite.config.ts`, `capacitor.config.ts`, `.env.example`.
  - Confirmed `TwoAccountUpiVerification.test.tsx` uses synthetic non-identifiable fixtures.

### FIND-10 — `public.profiles` Exposure & Least-Privilege Hardening
- **Implemented Client Changes**:
  - `src/context/AuthContext.tsx`: Narrowed `Profile` type (`Pick<..., 'id' | 'display_name' | 'created_at' | 'updated_at'>`) and replaced `.select('*')` with `.select(PROFILE_SELECT_COLUMNS)`.
  - `src/components/profile/ProfileScreen.tsx`: Replaced `.select('*')` on display name update with `.select(PROFILE_SELECT_COLUMNS)`.
  - `src/context/__tests__/AuthContext.test.tsx` and `src/components/profile/__tests__/ProfileScreen.test.tsx`: Verified explicit non-PII column selection.
- **Database Changes Deferred (APPROVAL REQUIRED)**:
  - Forward-only SQL migration required to:
    1. Revoke direct `INSERT` on `public.profiles` from `authenticated` and drop `profiles_insert_self` (`handle_new_user()` trigger already provisions rows via `SECURITY DEFINER`).
    2. Narrow `SELECT` and `UPDATE` privileges on `public.profiles` for `authenticated` to `(id, display_name, created_at, updated_at)` / `(display_name, updated_at)` after updating any legacy SQL verification scripts referencing `profiles.phone`.

### FIND-11 — Native Bridge Error Sanitization & Private QR Storage Security
- **Implemented Code Changes**:
  - `android/app/src/main/java/com/bharde/app/UpiChooserPlugin.java` (prior fix, reverified): Rejects launch failures with generic `"Could not open UPI app chooser."` and code `"LAUNCH_FAILED"` (never forwards `ex.getMessage()`).
  - `src/utils/upi.ts`: Maps Capacitor plugin rejection `code` (`INVALID_URI`, `NO_UPI_APP`, `LAUNCH_FAILED`) to sanitized `UpiLaunchError` instances without exposing native exception strings.
  - `src/lib/paymentDetailsService.ts`: Replaced `.select('*')` on `user_payment_details` with explicit `USER_PAYMENT_DETAILS_SELECT` and `CO_MEMBER_PAYMENT_DETAILS_SELECT` projections; preserves static sanitized errors.
  - Tests added/updated: `src/utils/__tests__/upi.test.ts`, `src/lib/__tests__/paymentDetailsService.test.ts`.
- **Storage Policy / TTL Assessment (APPROVAL REQUIRED for TTL reduction)**:
  - Private bucket `upi-qr-codes` (`public = false`) enforces `private.shares_active_group_with(auth.uid(), ...)` (`left_at IS NULL`) on `SELECT` and owner-folder scoping on writes.
  - Removed group members cannot read `user_payment_details` or mint new signed URLs.
  - Pre-issued signed URLs remain valid bearer tokens at Supabase Storage gateway until `SIGNED_URL_TTL_SECONDS = 3600` (1 hour) expires. Shortening TTL (e.g., to `300s`) requires product approval alongside `<img>` `onError` URL refresh handling so modals open for >5 minutes do not break.
