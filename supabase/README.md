# BHARDE. — Supabase Database Foundation (Phase 5.2)

This directory contains the version-controlled PostgreSQL migrations for **Phase 5.2** (schema, integrity constraints, indexes, append-only ledger protection, and Row Level Security).

## Migration Files

1. `migrations/20261128000001_phase5_2_core_schema.sql`
   - Creates `profiles`, `groups`, `group_members`, `group_invites`, `rides`, `ride_shares`, `settlements`, `settlement_allocations`, `refunds`, `refund_allocations`, `ledger_entries`, and `notifications`.
   - Enforces `BIGINT` integer-paise amounts, composite `(id, group_id)` cross-group foreign keys, and an append-only `BEFORE UPDATE OR DELETE` trigger on `ledger_entries`.
2. `migrations/20261128000002_phase5_2_rls_and_helpers.sql`
   - Creates `private` membership authorization helpers (`SECURITY DEFINER`, fixed `search_path`).
   - Enables RLS on all 12 tables and revokes all direct client write privileges on financial tables.
3. `migrations/20261128000003_phase5_2_integrity_remediation.sql`
   - Forward-only remediation migration addressing Phase 5.2 review findings:
     - Enforces `refund_allocations` ownership against `refunds(id, group_id, original_settlement_id)`.
     - Enforces `notifications` recipient identity against `group_members(id, group_id, user_id)`.
     - Refactors `private.is_active_group_member(uuid)` and `private.is_group_admin(uuid)` to derive the caller from `auth.uid()` and drops the 2-argument signatures.
     - Adds a statement-level `BEFORE TRUNCATE` trigger on `public.ledger_entries`.
     - Updates `COMMENT ON TABLE public.refund_allocations`.
4. `tests/phase5_2_verification.sql`
   - Transaction-wrapped (`BEGIN ... ROLLBACK`) SQL verification script covering RLS (positive and negative), cross-group FKs, refund allocation ownership, notification recipient identity, helper function security, ledger immutability (UPDATE/DELETE/TRUNCATE), self-debt checks, and profile privacy.

## Deferred to Phase 5.3 (Not Implemented Here)

- Transactional `SECURITY DEFINER` RPCs for ride creation, offline payment reporting/confirmation/rejection, ride cancellation/reversal, refund reporting/confirmation/rejection, and group creation/invite joining.
- **Cross-row invariants & concurrency:**
  - `sum(ride_shares.amount_paise) = rides.total_paise` cannot be enforced with a row-level `CHECK` constraint and must be enforced inside `rpc_create_ride`.
  - Future refund RPCs must validate that the original settlement is `CONFIRMED` and that the amount being refunded does not exceed the refundable amount.
  - Concurrent debt/refund reservation checks must lock the underlying `rides` (and `settlements` for refunds) rows in deterministic UUID order using `SELECT ... FOR UPDATE` before computing available amounts, rather than locking only existing allocation rows.
  - `group_invites` validation: Phase 5.3 join RPC will hash the user-submitted invite code and match against `group_invites.invite_code_hash` while checking `expires_at`, `revoked_at`, and `use_count < max_uses`.

## Local Validation Commands

From the `BHARDE` project root (PowerShell):

```powershell
npx supabase start
npx supabase db reset
Get-Content supabase/tests/phase5_2_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
npx supabase db lint --local
```