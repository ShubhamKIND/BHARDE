-- ============================================================================
-- BHARDE. Phase 5.2 — SQL Schema, Integrity & RLS Verification Script
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_2_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
--
-- UUID reference map (all standard 8-4-4-4-12 hex format):
--   User IDs (auth.users / profiles):
--     Shubham  : 11111111-1111-1111-1111-111111111111
--     Meera    : 22222222-2222-2222-2222-222222222222
--     Outsider : 33333333-3333-3333-3333-333333333333
--   Group IDs:
--     College Friends : aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
--     Daily Commute   : bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb
--   Group member IDs:
--     Shubham  in College Friends : aa111111-1111-1111-1111-111111111111
--     Meera    in College Friends : aa222222-2222-2222-2222-222222222222
--     Outsider in Daily Commute   : bb333333-3333-3333-3333-333333333333
--   Ride IDs:
--     ride-1 : ee111111-1111-1111-1111-111111111111
--   Ledger entry IDs:
--     ledger-1 : ee111111-1111-1111-1111-111111111112
--   Settlement IDs:
--     settlement-1 : cc111111-1111-1111-1111-111111111111
--     settlement-2 : cc222222-2222-2222-2222-222222222222
--   Refund IDs:
--     refund-1 : dd111111-1111-1111-1111-111111111111
-- ============================================================================

BEGIN;

-- 1. Verify RLS is enabled on all 12 application tables
DO $$
DECLARE
  v_missing_rls text;
BEGIN
  SELECT string_agg(c.relname, ', ')
  INTO v_missing_rls
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname IN (
      'profiles', 'groups', 'group_members', 'group_invites',
      'rides', 'ride_shares', 'settlements', 'settlement_allocations',
      'refunds', 'refund_allocations', 'ledger_entries', 'notifications'
    )
    AND NOT c.relrowsecurity;

  IF v_missing_rls IS NOT NULL THEN
    RAISE EXCEPTION 'RLS not enabled on: %', v_missing_rls;
  END IF;
END $$;

-- 2. Seed synthetic auth users & profiles (service/postgres context)
INSERT INTO auth.users (id, email)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'shubham@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'meera@example.com'),
  ('33333333-3333-3333-3333-333333333333', 'outsider@example.com')
ON CONFLICT (id) DO NOTHING;

-- Seeded profiles use ON CONFLICT DO UPDATE so they remain compatible with
-- the Phase 5.4 on_auth_user_created trigger that auto-provisions public.profiles.
INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'Shubham', '+919800000001'),
  ('22222222-2222-2222-2222-222222222222', 'Meera', '+919800000002'),
  ('33333333-3333-3333-3333-333333333333', 'Outsider', '+919800000003')
ON CONFLICT (id) DO UPDATE
SET display_name = EXCLUDED.display_name,
    phone = EXCLUDED.phone;

INSERT INTO public.groups (id, name, created_by)
VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'College Friends', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Daily Commute',   '33333333-3333-3333-3333-333333333333');

INSERT INTO public.group_members (id, group_id, user_id, display_name, role)
VALUES
  ('aa111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'Shubham', 'ADMIN'),
  ('aa222222-2222-2222-2222-222222222222', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'Meera', 'MEMBER'),
  ('bb333333-3333-3333-3333-333333333333', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'Outsider', 'ADMIN');

INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'hash-college-friends-invite-1', 'aa111111-1111-1111-1111-111111111111');

-- 3. Duplicate active membership must fail
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.group_members (group_id, user_id, display_name)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'Shubham Dup');
  EXCEPTION WHEN unique_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: duplicate active membership was not rejected';
  END IF;
END $$;

-- 4. Cross-group ride payer FK must fail
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.rides (
      group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
      description, ride_at, total_paise, split_type, idempotency_key
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aa111111-1111-1111-1111-111111111111',
      'bb333333-3333-3333-3333-333333333333',
      'Outsider', 'Cross-group test', now(), 10000, 'equal', 'idem-cross-ride'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: cross-group ride payer was not rejected';
  END IF;
END $$;

-- 5. Valid ride + shares + duplicate ride_share rejection
INSERT INTO public.rides (
  id, group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
  description, ride_at, total_paise, split_type, idempotency_key
) VALUES (
  'ee111111-1111-1111-1111-111111111111',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aa111111-1111-1111-1111-111111111111',
  'aa111111-1111-1111-1111-111111111111',
  'Shubham', 'Station to Campus', now(), 10000, 'equal', 'idem-ride-1'
);

INSERT INTO public.ride_shares (ride_id, group_id, member_id, member_name_snapshot, amount_paise)
VALUES
  ('ee111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'aa111111-1111-1111-1111-111111111111', 'Shubham', 5000),
  ('ee111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'aa222222-2222-2222-2222-222222222222', 'Meera', 5000);

DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.ride_shares (ride_id, group_id, member_id, member_name_snapshot, amount_paise)
    VALUES ('ee111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'aa222222-2222-2222-2222-222222222222', 'Meera', 5000);
  EXCEPTION WHEN unique_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: duplicate ride_share was not rejected';
  END IF;
END $$;

-- 6. Valid settlement + refund + refund_allocation ownership check (Fix 2)
INSERT INTO public.settlements (
  id, group_id, payer_member_id, payer_name_snapshot,
  recipient_member_id, recipient_name_snapshot, reported_by_member_id,
  amount_paise, status, payment_method,
  request_idempotency_key, confirmation_idempotency_key, resolved_at
) VALUES
  (
    'cc111111-1111-1111-1111-111111111111',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'aa222222-2222-2222-2222-222222222222', 'Meera',
    'aa111111-1111-1111-1111-111111111111', 'Shubham',
    'aa222222-2222-2222-2222-222222222222',
    5000, 'CONFIRMED', 'CASH',
    'req-s1', 'conf-s1', now()
  ),
  (
    'cc222222-2222-2222-2222-222222222222',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'aa222222-2222-2222-2222-222222222222', 'Meera',
    'aa111111-1111-1111-1111-111111111111', 'Shubham',
    'aa222222-2222-2222-2222-222222222222',
    1000, 'CONFIRMED', 'MANUAL_UPI',
    'req-s2', 'conf-s2', now()
  );

INSERT INTO public.settlement_allocations (
  settlement_id, group_id, ride_id, debtor_member_id, creditor_member_id,
  amount_paise, allocation_state
) VALUES
  (
    'cc111111-1111-1111-1111-111111111111',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'ee111111-1111-1111-1111-111111111111',
    'aa222222-2222-2222-2222-222222222222',
    'aa111111-1111-1111-1111-111111111111',
    4000, 'CONFIRMED'
  ),
  (
    'cc222222-2222-2222-2222-222222222222',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'ee111111-1111-1111-1111-111111111111',
    'aa222222-2222-2222-2222-222222222222',
    'aa111111-1111-1111-1111-111111111111',
    1000, 'CONFIRMED'
  );

INSERT INTO public.refunds (
  id, group_id, original_settlement_id,
  refunding_member_id, refunding_name_snapshot,
  receiving_member_id, receiving_name_snapshot,
  reported_by_member_id, amount_paise, status,
  request_idempotency_key, confirmation_idempotency_key
) VALUES (
  'dd111111-1111-1111-1111-111111111111',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'cc111111-1111-1111-1111-111111111111',
  'aa111111-1111-1111-1111-111111111111', 'Shubham',
  'aa222222-2222-2222-2222-222222222222', 'Meera',
  'aa111111-1111-1111-1111-111111111111',
  1000, 'PENDING',
  'req-rf1', 'conf-rf1'
);

-- Valid refund allocation referencing settlement-1 succeeds
INSERT INTO public.refund_allocations (
  refund_id, settlement_id, group_id, ride_id,
  debtor_member_id, creditor_member_id, amount_paise, allocation_state
) VALUES (
  'dd111111-1111-1111-1111-111111111111',
  'cc111111-1111-1111-1111-111111111111',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'ee111111-1111-1111-1111-111111111111',
  'aa222222-2222-2222-2222-222222222222',
  'aa111111-1111-1111-1111-111111111111',
  1000, 'RESERVED'
);

-- Mismatched refund allocation referencing settlement-2 (wrong settlement for refund-1) must fail
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.refund_allocations (
      refund_id, settlement_id, group_id, ride_id,
      debtor_member_id, creditor_member_id, amount_paise, allocation_state
    ) VALUES (
      'dd111111-1111-1111-1111-111111111111',
      'cc222222-2222-2222-2222-222222222222',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'ee111111-1111-1111-1111-111111111111',
      'aa222222-2222-2222-2222-222222222222',
      'aa111111-1111-1111-1111-111111111111',
      500, 'RESERVED'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: refund_allocation with mismatched settlement_id was not rejected';
  END IF;
END $$;

-- 7. Notification recipient identity verification (Fix 3, updated for Phase 5.3.1 column names)
-- Valid notifications for Shubham and Meera
INSERT INTO public.notifications (
  group_id, recipient_user_id, notification_type, settlement_id, refund_id,
  initiator_member_id, initiator_name_snapshot,
  counterparty_member_id, counterparty_name_snapshot,
  notification_recipient_member_id,
  amount_paise, payment_method, status
) VALUES
  (
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    'PAYMENT_CONFIRMATION_REQUESTED',
    'cc111111-1111-1111-1111-111111111111',
    NULL,
    'aa222222-2222-2222-2222-222222222222', 'Meera',
    'aa111111-1111-1111-1111-111111111111', 'Shubham',
    'aa111111-1111-1111-1111-111111111111',
    5000, 'CASH', 'CONFIRMED'
  ),
  (
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '22222222-2222-2222-2222-222222222222',
    'REFUND_CONFIRMATION_REQUESTED',
    NULL,
    'dd111111-1111-1111-1111-111111111111',
    'aa111111-1111-1111-1111-111111111111', 'Shubham',
    'aa222222-2222-2222-2222-222222222222', 'Meera',
    'aa222222-2222-2222-2222-222222222222',
    1000, NULL, 'PENDING_CONFIRMATION'
  );

-- Mismatched notification combining Shubham's user_id with Meera's group_member_id must fail
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, settlement_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, payment_method, status
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      '11111111-1111-1111-1111-111111111111', -- Shubham's user_id
      'PAYMENT_CONFIRMATION_REQUESTED',
      'cc111111-1111-1111-1111-111111111111',
      'aa222222-2222-2222-2222-222222222222', 'Meera',
      'aa111111-1111-1111-1111-111111111111', 'Shubham',
      'aa222222-2222-2222-2222-222222222222', -- Meera's member_id!
      5000, 'CASH', 'PENDING_CONFIRMATION'
    );
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notification with mismatched recipient_user_id and recipient_member_id was not rejected';
  END IF;
END $$;

-- 8. Ledger self-debt, invalid source reference, and append-only UPDATE/DELETE/TRUNCATE checks (Fixes 1 & 5)
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.ledger_entries (
      event_id, group_id, type, from_member_id, from_member_name_snapshot,
      to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
    ) VALUES (
      'ev-self', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'RIDE_CHARGE',
      'aa111111-1111-1111-1111-111111111111', 'Shubham',
      'aa111111-1111-1111-1111-111111111111', 'Shubham',
      5000, 'ee111111-1111-1111-1111-111111111111', 'idem-self-debt'
    );
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: self-debt ledger entry was not rejected';
  END IF;
END $$;

DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.ledger_entries (
      event_id, group_id, type, from_member_id, from_member_name_snapshot,
      to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
    ) VALUES (
      'ev-bad-src', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'SETTLEMENT_CONFIRMED',
      'aa222222-2222-2222-2222-222222222222', 'Meera',
      'aa111111-1111-1111-1111-111111111111', 'Shubham',
      5000, 'ee111111-1111-1111-1111-111111111111', 'idem-bad-src'
    );
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: invalid event/source reference was not rejected';
  END IF;
END $$;

INSERT INTO public.ledger_entries (
  id, event_id, group_id, type, from_member_id, from_member_name_snapshot,
  to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
) VALUES (
  'ee111111-1111-1111-1111-111111111112',
  'ride_post:r1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'RIDE_CHARGE',
  'aa222222-2222-2222-2222-222222222222', 'Meera',
  'aa111111-1111-1111-1111-111111111111', 'Shubham',
  5000, 'ee111111-1111-1111-1111-111111111111', 'ride_charge:r1:aa2'
);

-- Fix 1: Reliable UPDATE immutability test (distinguishes trigger error from test failure)
DO $$
DECLARE
  v_blocked boolean := false;
  v_amount bigint;
BEGIN
  BEGIN
    UPDATE public.ledger_entries
      SET amount_paise = 1
      WHERE id = 'ee111111-1111-1111-1111-111111111112';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'ledger_entries is append-only: UPDATE%' THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger UPDATE was not blocked by append-only trigger';
  END IF;

  SELECT amount_paise INTO v_amount
  FROM public.ledger_entries
  WHERE id = 'ee111111-1111-1111-1111-111111111112';

  IF v_amount IS DISTINCT FROM 5000 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger row amount_paise changed after blocked UPDATE (got %)', v_amount;
  END IF;
END $$;

-- Fix 1: Reliable DELETE immutability test (distinguishes trigger error from test failure)
DO $$
DECLARE
  v_blocked boolean := false;
  v_count int;
BEGIN
  BEGIN
    DELETE FROM public.ledger_entries
      WHERE id = 'ee111111-1111-1111-1111-111111111112';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'ledger_entries is append-only: DELETE%' THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger DELETE was not blocked by append-only trigger';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.ledger_entries
  WHERE id = 'ee111111-1111-1111-1111-111111111112';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger row missing after blocked DELETE';
  END IF;
END $$;

-- Fix 5: Statement-level BEFORE TRUNCATE protection test (privileged role)
DO $$
DECLARE
  v_blocked boolean := false;
  v_count int;
BEGIN
  BEGIN
    TRUNCATE TABLE public.ledger_entries;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'ledger_entries is append-only: TRUNCATE%' THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger TRUNCATE was not blocked by trigger';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.ledger_entries
  WHERE id = 'ee111111-1111-1111-1111-111111111112';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger row missing after blocked TRUNCATE';
  END IF;
END $$;

-- 9. RLS, privacy, and auth-helper verification as authenticated user (Meera) (Fixes 4 & 6)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

-- Positive RLS checks: Meera can read her own profile, group, rides, and financial records
DO $$
DECLARE
  v_count int;
BEGIN
  SELECT count(*) INTO v_count FROM public.profiles WHERE id = '22222222-2222-2222-2222-222222222222';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read her own profile';
  END IF;

  SELECT count(*) INTO v_count FROM public.groups WHERE id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends group';
  END IF;

  SELECT count(*) INTO v_count FROM public.group_members WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends members (got %)', v_count;
  END IF;

  SELECT count(*) INTO v_count FROM public.rides WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends rides';
  END IF;

  SELECT count(*) INTO v_count FROM public.ride_shares WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends ride_shares';
  END IF;

  SELECT count(*) INTO v_count FROM public.settlements WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends settlements';
  END IF;

  SELECT count(*) INTO v_count FROM public.settlement_allocations WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends settlement_allocations';
  END IF;

  SELECT count(*) INTO v_count FROM public.refunds WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends refunds';
  END IF;

  SELECT count(*) INTO v_count FROM public.refund_allocations WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends refund_allocations';
  END IF;

  SELECT count(*) INTO v_count FROM public.ledger_entries WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read College Friends ledger_entries';
  END IF;

  SELECT count(*) INTO v_count FROM public.notifications WHERE recipient_user_id = '22222222-2222-2222-2222-222222222222';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: Meera cannot read her own notification';
  END IF;
END $$;

-- Negative RLS checks: Meera cannot read Shubham's profile, unrelated group rides, or Shubham's notifications
DO $$
DECLARE
  v_count int;
BEGIN
  SELECT count(*) INTO v_count FROM public.profiles WHERE id = '11111111-1111-1111-1111-111111111111';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'Privacy violation: Meera read Shubham profile';
  END IF;

  SELECT count(*) INTO v_count FROM public.groups WHERE id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'RLS violation: Meera read unrelated Daily Commute group';
  END IF;

  SELECT count(*) INTO v_count FROM public.rides WHERE group_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'RLS violation: Meera read unrelated group rides';
  END IF;

  SELECT count(*) INTO v_count FROM public.notifications WHERE recipient_user_id = '11111111-1111-1111-1111-111111111111';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'Privacy violation: Meera read Shubham notification';
  END IF;

  SELECT count(*) INTO v_count FROM public.group_invites WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'RLS violation: non-admin Meera read College Friends invite metadata';
  END IF;
END $$;

-- Fix 4: Helper functions only evaluate auth.uid() and cannot probe arbitrary user IDs
DO $$
DECLARE
  v_probing_blocked boolean := false;
BEGIN
  IF NOT private.is_active_group_member('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Meera should be active member of College Friends';
  END IF;

  IF private.is_active_group_member('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Meera should not be active member of Daily Commute';
  END IF;

  IF private.is_group_admin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Meera should not be admin of College Friends';
  END IF;

  BEGIN
    PERFORM private.is_active_group_member(
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid,
      '33333333-3333-3333-3333-333333333333'::uuid
    );
  EXCEPTION WHEN undefined_function THEN
    v_probing_blocked := true;
  END;

  IF NOT v_probing_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: 2-argument user-probing helper still exists';
  END IF;
END $$;

-- Meera cannot directly INSERT into ledger_entries
DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    INSERT INTO public.ledger_entries (
      event_id, group_id, type, from_member_id, from_member_name_snapshot,
      to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
    ) VALUES (
      'ev-unauth', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'RIDE_CHARGE',
      'aa222222-2222-2222-2222-222222222222', 'Meera',
      'aa111111-1111-1111-1111-111111111111', 'Shubham',
      100, 'ee111111-1111-1111-1111-111111111111', 'idem-unauth'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unauthorized ledger INSERT was not rejected';
  END IF;
END $$;

-- 10. Positive admin authorization & invite metadata check as authenticated user (Shubham)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_count int;
BEGIN
  IF NOT private.is_group_admin('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Shubham should be ADMIN of College Friends';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.group_invites
  WHERE group_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS over-restriction: ADMIN Shubham cannot read College Friends invite metadata (got %)', v_count;
  END IF;
END $$;

ROLLBACK;
