-- ============================================================================
-- BHARDE. Phase 5.3.1 — Transactional RPC & Integrity Verification Script
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_3_1_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- ============================================================================

BEGIN;

-- 1. Seed synthetic auth users & profiles (service/postgres context)
INSERT INTO auth.users (id, email)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'shubham@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'meera@example.com'),
  ('33333333-3333-3333-3333-333333333333', 'outsider@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'Shubham', '+919800000001'),
  ('22222222-2222-2222-2222-222222222222', 'Meera', '+919800000002'),
  ('33333333-3333-3333-3333-333333333333', 'Outsider', '+919800000003')
ON CONFLICT (id) DO NOTHING;

-- 2. Group creation, invite join, and idempotency tests (as Shubham)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_res1 jsonb;
  v_res2 jsonb;
  v_group_id uuid;
  v_shubham_member_id uuid;
  v_reused_rejected boolean := false;
BEGIN
  v_res1 := public.rpc_create_group('Phase 5.3.1 Group', 'Test group', 'idem-grp-1');
  v_group_id := (v_res1->>'group_id')::uuid;
  v_shubham_member_id := (v_res1->>'member_id')::uuid;

  -- Idempotent replay: same key + same payload returns identical result
  v_res2 := public.rpc_create_group('Phase 5.3.1 Group', 'Test group', 'idem-grp-1');
  IF v_res1 <> v_res2 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: idempotent replay mismatch % vs %', v_res1, v_res2;
  END IF;

  -- Same key + different payload must raise IDEMPOTENCY_KEY_REUSED
  BEGIN
    PERFORM public.rpc_create_group('Different Name', 'Test group', 'idem-grp-1');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%IDEMPOTENCY_KEY_REUSED%' THEN
      v_reused_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_reused_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: IDEMPOTENCY_KEY_REUSED not raised';
  END IF;

  PERFORM set_config('bharde.test_group_id', v_group_id::text, true);
  PERFORM set_config('bharde.shubham_member_id', v_shubham_member_id::text, true);
END $$;

-- Seed an invite as postgres (invite creation RPC is Phase 5.3.2)
RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.test_group_id')::uuid,
  encode(digest('JOIN-531', 'sha256'), 'hex'),
  current_setting('bharde.shubham_member_id')::uuid
);

-- Meera joins via invite
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_join jsonb;
BEGIN
  -- Same key 'idem-grp-1' as Shubham, but different user_id -> must succeed independently
  v_join := public.rpc_join_group_with_invite('JOIN-531', NULL, 'idem-grp-1');
  PERFORM set_config('bharde.meera_member_id', (v_join->>'member_id'), true);
END $$;

-- 3. Confirmed-payment cancellation and refund lifecycle
-- Shubham creates Ride R1: ₹100 total (Shubham paid; Shubham share ₹40, Meera share ₹60)
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_ride jsonb;
BEGIN
  v_ride := public.rpc_create_ride(
    v_group_id,
    v_shubham,
    'R1 Station Ride',
    now(),
    10000,
    'custom',
    jsonb_build_array(
      jsonb_build_object('member_id', v_shubham, 'amount_paise', 4000),
      jsonb_build_object('member_id', v_meera, 'amount_paise', 6000)
    ),
    'idem-r1'
  );
  PERFORM set_config('bharde.r1_id', (v_ride->>'ride_id'), true);
END $$;

-- Meera reports payment of ₹60 (6000 paise) for R1
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_settlement jsonb;
  v_self_confirm_blocked boolean := false;
BEGIN
  v_settlement := public.rpc_report_payment(
    v_group_id,
    v_shubham,
    6000,
    'CASH',
    jsonb_build_array(
      jsonb_build_object(
        'ride_id', v_r1,
        'debtor_member_id', v_meera,
        'creditor_member_id', v_shubham,
        'amount_paise', 6000
      )
    ),
    'Paid cash',
    'idem-s1'
  );
  PERFORM set_config('bharde.s1_id', (v_settlement->>'settlement_id'), true);

  -- Payer (Meera) cannot confirm her own payment
  BEGIN
    PERFORM public.rpc_confirm_payment((v_settlement->>'settlement_id')::uuid, 'idem-s1-self-conf');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%CONFIRMER_MUST_BE_RECIPIENT%' THEN
      v_self_confirm_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_self_confirm_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer was allowed to confirm own payment';
  END IF;
END $$;

-- Shubham confirms payment S1, then cancels R1
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_conf jsonb;
  v_cancel jsonb;
  v_s1_status text;
  v_sa_state text;
  v_rev_count integer;
  v_rf1 jsonb;
  v_rf2 jsonb;
  v_over_rejected boolean := false;
BEGIN
  v_conf := public.rpc_confirm_payment(v_s1, 'idem-s1-conf');
  IF v_conf->>'status' <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S1 not CONFIRMED';
  END IF;

  -- Cancel R1 after payment S1 is CONFIRMED
  v_cancel := public.rpc_cancel_ride(v_r1, 'idem-r1-cancel');
  IF v_cancel->>'status' <> 'CANCELLED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: R1 not CANCELLED';
  END IF;

  -- Verify S1 remains CONFIRMED and its allocation remains CONFIRMED
  SELECT status INTO v_s1_status FROM public.settlements WHERE id = v_s1;
  SELECT allocation_state INTO v_sa_state FROM public.settlement_allocations WHERE settlement_id = v_s1;
  SELECT count(*) INTO v_rev_count FROM public.ledger_entries WHERE ride_id = v_r1 AND type = 'RIDE_REVERSAL';

  IF v_s1_status <> 'CONFIRMED' OR v_sa_state <> 'CONFIRMED' OR v_rev_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: confirmed settlement survival failed (status=%, alloc=%, rev=%)',
      v_s1_status, v_sa_state, v_rev_count;
  END IF;

  -- Shubham reports partial refund ₹20 (2000 paise) against S1/R1
  v_rf1 := public.rpc_report_refund(
    v_s1,
    2000,
    jsonb_build_array(
      jsonb_build_object(
        'ride_id', v_r1,
        'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
        'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
        'amount_paise', 2000
      )
    ),
    'Partial refund 20',
    'idem-rf1'
  );
  PERFORM set_config('bharde.rf1_id', (v_rf1->>'refund_id'), true);

  -- Shubham reports second pending refund ₹10 (1000 paise) -> consumes capacity (remaining = 3000)
  v_rf2 := public.rpc_report_refund(
    v_s1,
    1000,
    jsonb_build_array(
      jsonb_build_object(
        'ride_id', v_r1,
        'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
        'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
        'amount_paise', 1000
      )
    ),
    'Pending refund 10',
    'idem-rf2'
  );
  PERFORM set_config('bharde.rf2_id', (v_rf2->>'refund_id'), true);

  -- Over-refund ₹31 (3100 paise) must be rejected
  BEGIN
    PERFORM public.rpc_report_refund(
      v_s1,
      3100,
      jsonb_build_array(
        jsonb_build_object(
          'ride_id', v_r1,
          'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
          'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
          'amount_paise', 3100
        )
      ),
      'Over refund',
      'idem-rf-over'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%INSUFFICIENT_REFUND_CAPACITY%' THEN
      v_over_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_over_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: over-refund was not rejected';
  END IF;
END $$;

-- Meera confirms rf1 (₹20), rejects rf2 (₹10, releasing capacity back to ₹40)
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_rf1 uuid := current_setting('bharde.rf1_id')::uuid;
  v_rf2 uuid := current_setting('bharde.rf2_id')::uuid;
BEGIN
  PERFORM public.rpc_confirm_refund(v_rf1, 'idem-rf1-conf');
  PERFORM public.rpc_reject_refund(v_rf2, 'Wrong amount', 'idem-rf2-rej');
END $$;

-- Shubham reports remaining ₹40 (4000 paise) and Meera confirms -> balances reconcile to 0!
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_rf3 jsonb;
BEGIN
  v_rf3 := public.rpc_report_refund(
    current_setting('bharde.s1_id')::uuid,
    4000,
    jsonb_build_array(
      jsonb_build_object(
        'ride_id', current_setting('bharde.r1_id')::uuid,
        'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
        'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
        'amount_paise', 4000
      )
    ),
    'Remaining refund 40',
    'idem-rf3'
  );
  PERFORM set_config('bharde.rf3_id', (v_rf3->>'refund_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_shubham_bal bigint;
  v_meera_bal bigint;
BEGIN
  PERFORM public.rpc_confirm_refund(current_setting('bharde.rf3_id')::uuid, 'idem-rf3-conf');

  -- Compute net ledger balances per src/utils/ledger.ts convention
  SELECT
    COALESCE(SUM(CASE
      WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND to_member_id = v_shubham THEN amount_paise
      WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND from_member_id = v_shubham THEN -amount_paise
      WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND from_member_id = v_shubham THEN amount_paise
      WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND to_member_id = v_shubham THEN -amount_paise
      ELSE 0
    END), 0),
    COALESCE(SUM(CASE
      WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND to_member_id = v_meera THEN amount_paise
      WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND from_member_id = v_meera THEN -amount_paise
      WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND from_member_id = v_meera THEN amount_paise
      WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND to_member_id = v_meera THEN -amount_paise
      ELSE 0
    END), 0)
  INTO v_shubham_bal, v_meera_bal
  FROM public.ledger_entries
  WHERE group_id = v_group_id;

  IF v_shubham_bal <> 0 OR v_meera_bal <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: balances did not reconcile to 0 (shubham=%, meera=%)',
      v_shubham_bal, v_meera_bal;
  END IF;
END $$;

-- 4. Pending-settlement cancellation (multi-ride)
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_r2 jsonb;
  v_r3 jsonb;
BEGIN
  v_r2 := public.rpc_create_ride(
    v_group_id, v_shubham, 'R2 Auto', now(), 4000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_meera, 'amount_paise', 4000)),
    'idem-r2'
  );
  v_r3 := public.rpc_create_ride(
    v_group_id, v_shubham, 'R3 Auto', now(), 6000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_meera, 'amount_paise', 6000)),
    'idem-r3'
  );
  PERFORM set_config('bharde.r2_id', (v_r2->>'ride_id'), true);
  PERFORM set_config('bharde.r3_id', (v_r3->>'ride_id'), true);
END $$;

-- Meera reports pending settlement S2 spanning R2 (₹40) and R3 (₹60)
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_s2 jsonb;
BEGIN
  v_s2 := public.rpc_report_payment(
    v_group_id, v_shubham, 10000, 'MANUAL_UPI',
    jsonb_build_array(
      jsonb_build_object('ride_id', v_r2, 'debtor_member_id', v_meera, 'creditor_member_id', v_shubham, 'amount_paise', 4000),
      jsonb_build_object('ride_id', v_r3, 'debtor_member_id', v_meera, 'creditor_member_id', v_shubham, 'amount_paise', 6000)
    ),
    'Multi-ride payment',
    'idem-s2'
  );
  PERFORM set_config('bharde.s2_id', (v_s2->>'settlement_id'), true);
END $$;

-- Shubham cancels R3 -> S2 must become REJECTED, both R2 and R3 allocations RELEASED,
-- confirm S2 must fail, and S2 cannot be used as refund source
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_s2 uuid := current_setting('bharde.s2_id')::uuid;
  v_s2_status text;
  v_non_released integer;
  v_notif_count integer;
  v_confirm_blocked boolean := false;
  v_refund_blocked boolean := false;
BEGIN
  PERFORM public.rpc_cancel_ride(v_r3, 'idem-r3-cancel');

  SELECT status INTO v_s2_status FROM public.settlements WHERE id = v_s2;
  SELECT count(*) INTO v_non_released
  FROM public.settlement_allocations
  WHERE settlement_id = v_s2 AND allocation_state <> 'RELEASED';

  IF v_s2_status <> 'REJECTED' OR v_non_released <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: multi-ride pending settlement void failed (status=%, non_released=%)',
      v_s2_status, v_non_released;
  END IF;

  -- Shubham (non-recipient) must not see Meera's PAYMENT_REJECTED notification via RLS
  SELECT count(*) INTO v_notif_count
  FROM public.notifications
  WHERE settlement_id = v_s2
    AND notification_type = 'PAYMENT_REJECTED';

  IF v_notif_count <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Shubham saw Meera notification via RLS';
  END IF;

  BEGIN
    PERFORM public.rpc_confirm_payment(v_s2, 'idem-s2-conf');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%SETTLEMENT_NOT_PENDING%' THEN
      v_confirm_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_confirm_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: voided settlement was confirmable';
  END IF;

  BEGIN
    PERFORM public.rpc_report_refund(
      v_s2,
      4000,
      jsonb_build_array(
        jsonb_build_object(
          'ride_id', current_setting('bharde.r2_id')::uuid,
          'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
          'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
          'amount_paise', 4000
        )
      ),
      'Invalid refund',
      'idem-rf-invalid'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%ORIGINAL_SETTLEMENT_NOT_CONFIRMED%' THEN
      v_refund_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_refund_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rejected settlement was allowed as refund source';
  END IF;
END $$;

-- Verify Meera (payer) received the automatic-void PAYMENT_REJECTED notification
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_s2 uuid := current_setting('bharde.s2_id')::uuid;
  v_notif_count integer;
BEGIN
  SELECT count(*) INTO v_notif_count
  FROM public.notifications
  WHERE settlement_id = v_s2
    AND notification_type = 'PAYMENT_REJECTED'
    AND note LIKE 'Automatically voided%';

  IF v_notif_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Meera did not receive automatic-void notification (got %)', v_notif_count;
  END IF;
END $$;

-- 5. Notification-party integrity constraint tests (service role)
RESET ROLE;
DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_rejected boolean;
BEGIN
  -- 5a. Mismatched settlement parties (swapped initiator/counterparty)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, settlement_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, payment_method, status
    ) VALUES (
      v_group_id, '22222222-2222-2222-2222-222222222222',
      'PAYMENT_REJECTED', v_s1,
      v_shubham, 'Shubham',
      v_meera, 'Meera',
      v_shubham,
      6000, 'CASH', 'REJECTED'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: mismatched settlement party notification allowed';
  END IF;

  -- 5b. Wrong notification_recipient_member_id role (counterparty on PAYMENT_REJECTED)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, settlement_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, payment_method, status
    ) VALUES (
      v_group_id, '11111111-1111-1111-1111-111111111111',
      'PAYMENT_REJECTED', v_s1,
      v_meera, 'Meera',
      v_shubham, 'Shubham',
      v_shubham,
      6000, 'CASH', 'REJECTED'
    );
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: wrong recipient role notification allowed';
  END IF;

  -- 5c. Duplicate (settlement_id, notification_type)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, settlement_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, payment_method, status
    ) VALUES (
      v_group_id, '22222222-2222-2222-2222-222222222222',
      'PAYMENT_CONFIRMED', v_s1,
      v_meera, 'Meera',
      v_shubham, 'Shubham',
      v_meera,
      6000, 'CASH', 'CONFIRMED'
    );
  EXCEPTION WHEN unique_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: duplicate settlement notification allowed';
  END IF;

  -- 5d. Notification recipient user/member mismatch (Meera's member_id with Shubham's user_id)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, settlement_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, payment_method, status
    ) VALUES (
      v_group_id, '11111111-1111-1111-1111-111111111111',
      'PAYMENT_REJECTED', v_s1,
      v_meera, 'Meera',
      v_shubham, 'Shubham',
      v_meera,
      6000, 'CASH', 'REJECTED'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notification recipient user/member mismatch allowed';
  END IF;

  -- 5e. Refund-party composite FK mismatch (swapped initiator/counterparty for rf1)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, refund_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, status
    ) VALUES (
      v_group_id, '11111111-1111-1111-1111-111111111111',
      'REFUND_REJECTED', current_setting('bharde.rf1_id')::uuid,
      v_meera, 'Meera',
      v_shubham, 'Shubham',
      v_meera,
      2000, 'REJECTED'
    );
  EXCEPTION WHEN foreign_key_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: refund-party composite FK mismatch allowed';
  END IF;

  -- 5f. Duplicate (refund_id, notification_type)
  v_rejected := false;
  BEGIN
    INSERT INTO public.notifications (
      group_id, recipient_user_id, notification_type, refund_id,
      initiator_member_id, initiator_name_snapshot,
      counterparty_member_id, counterparty_name_snapshot,
      notification_recipient_member_id,
      amount_paise, status
    ) VALUES (
      v_group_id, '11111111-1111-1111-1111-111111111111',
      'REFUND_CONFIRMED', current_setting('bharde.rf1_id')::uuid,
      v_shubham, 'Shubham',
      v_meera, 'Meera',
      v_shubham,
      2000, 'CONFIRMED'
    );
  EXCEPTION WHEN unique_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: duplicate refund notification allowed';
  END IF;
END $$;

-- 6. Same operation + same idempotency key across different users, equal-split enforcement,
--    multi-debtor missing reversal check, and outsider authorization
SET LOCAL ROLE authenticated;

-- 6a. Same operation (rpc_create_group) + same key ('idem-shared-op') by Shubham and Meera
DO $$
DECLARE
  v_g_shubham jsonb;
  v_g_meera jsonb;
BEGIN
  PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
  v_g_shubham := public.rpc_create_group('Shubham Same Key Group', NULL, 'idem-shared-op');

  PERFORM set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
  v_g_meera := public.rpc_create_group('Meera Same Key Group', NULL, 'idem-shared-op');

  IF (v_g_shubham->>'group_id')::uuid = (v_g_meera->>'group_id')::uuid THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: same key across users collided';
  END IF;
END $$;

-- 6b. Equal-split mismatch rejection & odd-paise equal-split correctness
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_first uuid;
  v_second uuid;
  v_rejected boolean;
  v_odd_ride jsonb;
  v_first_share bigint;
  v_second_share bigint;
BEGIN
  IF v_shubham::text < v_meera::text THEN
    v_first := v_shubham;
    v_second := v_meera;
  ELSE
    v_first := v_meera;
    v_second := v_shubham;
  END IF;

  -- Unequal shares labeled 'equal' must fail
  v_rejected := false;
  BEGIN
    PERFORM public.rpc_create_ride(
      v_group_id, v_shubham, 'Fake Equal', now(), 10000, 'equal',
      jsonb_build_array(
        jsonb_build_object('member_id', v_first, 'amount_paise', 4000),
        jsonb_build_object('member_id', v_second, 'amount_paise', 6000)
      ),
      'idem-eq-bad1'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%EQUAL_SPLIT_MISMATCH%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unequal shares labeled equal were not rejected';
  END IF;

  -- Odd-paise (101) with wrong remainder recipient must fail
  v_rejected := false;
  BEGIN
    PERFORM public.rpc_create_ride(
      v_group_id, v_shubham, 'Wrong Remainder Order', now(), 101, 'equal',
      jsonb_build_array(
        jsonb_build_object('member_id', v_first, 'amount_paise', 50),
        jsonb_build_object('member_id', v_second, 'amount_paise', 51)
      ),
      'idem-eq-bad2'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%EQUAL_SPLIT_MISMATCH%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: wrong odd-paise remainder order was not rejected';
  END IF;

  -- Odd-paise (101) with deterministic remainder (51 to lowest UUID, 50 to second) must succeed
  v_odd_ride := public.rpc_create_ride(
    v_group_id, v_shubham, 'Odd Paise Equal', now(), 101, 'equal',
    jsonb_build_array(
      jsonb_build_object('member_id', v_first, 'amount_paise', 51),
      jsonb_build_object('member_id', v_second, 'amount_paise', 50)
    ),
    'idem-eq-odd-ok'
  );

  SELECT amount_paise INTO v_first_share
  FROM public.ride_shares
  WHERE ride_id = (v_odd_ride->>'ride_id')::uuid AND member_id = v_first;

  SELECT amount_paise INTO v_second_share
  FROM public.ride_shares
  WHERE ride_id = (v_odd_ride->>'ride_id')::uuid AND member_id = v_second;

  IF v_first_share <> 51 OR v_second_share <> 50 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: odd-paise shares stored incorrectly (%, %)', v_first_share, v_second_share;
  END IF;
END $$;

-- 6c. Cancelled ride with multiple debtors: missing reversal for Debtor A cannot be masked by Debtor B's reversal
RESET ROLE;
DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_third_member uuid := gen_random_uuid();
  v_multi_ride uuid := gen_random_uuid();
  v_s_meera uuid := gen_random_uuid();
BEGIN
  -- Add Outsider as a 3rd active member in this test group for the multi-debtor fixture
  INSERT INTO public.group_members (id, group_id, user_id, display_name, role)
  VALUES (v_third_member, v_group_id, '33333333-3333-3333-3333-333333333333', 'Outsider', 'MEMBER');

  -- Synthetic cancelled ride with 2 debtors (Meera 3000, Outsider 5000)
  INSERT INTO public.rides (
    id, group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
    description, ride_at, total_paise, split_type, status, cancelled_at, cancelled_by_member_id, idempotency_key
  ) VALUES (
    v_multi_ride, v_group_id, v_shubham, v_shubham, 'Shubham',
    'Multi-debtor partial reversal fixture', now(), 8000, 'custom', 'CANCELLED', now(), v_shubham, 'idem-multi-rev-ride'
  );

  INSERT INTO public.ride_shares (ride_id, group_id, member_id, member_name_snapshot, amount_paise)
  VALUES
    (v_multi_ride, v_group_id, v_meera, 'Meera', 3000),
    (v_multi_ride, v_group_id, v_third_member, 'Outsider', 5000);

  -- Original RIDE_CHARGE for both debtors, but RIDE_REVERSAL ONLY for Outsider (missing Meera's reversal!)
  INSERT INTO public.ledger_entries (
    event_id, group_id, type, from_member_id, from_member_name_snapshot,
    to_member_id, to_member_name_snapshot, amount_paise, ride_id, idempotency_key
  ) VALUES
    ('rc-m', v_group_id, 'RIDE_CHARGE', v_meera, 'Meera', v_shubham, 'Shubham', 3000, v_multi_ride, 'idem-rc-meera-multi'),
    ('rc-o', v_group_id, 'RIDE_CHARGE', v_third_member, 'Outsider', v_shubham, 'Shubham', 5000, v_multi_ride, 'idem-rc-outsider-multi'),
    ('rr-o', v_group_id, 'RIDE_REVERSAL', v_shubham, 'Shubham', v_third_member, 'Outsider', 5000, v_multi_ride, 'idem-rr-outsider-multi');

  -- Confirmed settlement from Meera for 3000
  INSERT INTO public.settlements (
    id, group_id, payer_member_id, payer_name_snapshot, recipient_member_id, recipient_name_snapshot,
    reported_by_member_id, amount_paise, status, payment_method, request_idempotency_key, confirmation_idempotency_key, resolved_at
  ) VALUES (
    v_s_meera, v_group_id, v_meera, 'Meera', v_shubham, 'Shubham',
    v_meera, 3000, 'CONFIRMED', 'CASH', 'req-s-meera-multi', 'conf-s-meera-multi', now()
  );

  INSERT INTO public.settlement_allocations (
    settlement_id, group_id, ride_id, debtor_member_id, creditor_member_id, amount_paise, allocation_state
  ) VALUES (
    v_s_meera, v_group_id, v_multi_ride, v_meera, v_shubham, 3000, 'CONFIRMED'
  );

  PERFORM set_config('bharde.multi_ride_id', v_multi_ride::text, true);
  PERFORM set_config('bharde.s_meera_multi_id', v_s_meera::text, true);
  PERFORM set_config('bharde.third_member_id', v_third_member::text, true);
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    PERFORM public.rpc_report_refund(
      current_setting('bharde.s_meera_multi_id')::uuid,
      3000,
      jsonb_build_array(
        jsonb_build_object(
          'ride_id', current_setting('bharde.multi_ride_id')::uuid,
          'debtor_member_id', current_setting('bharde.meera_member_id')::uuid,
          'creditor_member_id', current_setting('bharde.shubham_member_id')::uuid,
          'amount_paise', 3000
        )
      ),
      'Should fail missing Meera reversal',
      'idem-rf-missing-pair-rev'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%CANCELLED_RIDE_MISSING_REVERSAL%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: another debtor reversal masked missing reversal for Meera';
  END IF;
END $$;

-- Remove temporary 3rd member before outsider authorization test
RESET ROLE;
UPDATE public.group_members SET left_at = now() WHERE id = current_setting('bharde.third_member_id')::uuid;

-- 6d. Actual outsider authorization attempts (Outsider is not an active member of test_group)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"33333333-3333-3333-3333-333333333333","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_shubham uuid := current_setting('bharde.shubham_member_id')::uuid;
  v_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_blocked boolean;
BEGIN
  -- Outsider cannot create ride
  v_blocked := false;
  BEGIN
    PERFORM public.rpc_create_ride(
      v_group_id, v_shubham, 'Outsider Ride', now(), 1000, 'custom',
      jsonb_build_array(jsonb_build_object('member_id', v_meera, 'amount_paise', 1000)),
      'idem-out-ride'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider created ride'; END IF;

  -- Outsider cannot cancel ride
  v_blocked := false;
  BEGIN
    PERFORM public.rpc_cancel_ride(v_r2, 'idem-out-cancel');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider cancelled ride'; END IF;

  -- Outsider cannot report payment
  v_blocked := false;
  BEGIN
    PERFORM public.rpc_report_payment(
      v_group_id, v_shubham, 1000, 'CASH',
      jsonb_build_array(jsonb_build_object('ride_id', v_r2, 'debtor_member_id', v_meera, 'creditor_member_id', v_shubham, 'amount_paise', 1000)),
      NULL, 'idem-out-pay'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider reported payment'; END IF;

  -- Outsider cannot report refund
  v_blocked := false;
  BEGIN
    PERFORM public.rpc_report_refund(
      v_s1, 1000,
      jsonb_build_array(jsonb_build_object('ride_id', current_setting('bharde.r1_id')::uuid, 'debtor_member_id', v_meera, 'creditor_member_id', v_shubham, 'amount_paise', 1000)),
      NULL, 'idem-out-refund'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider reported refund'; END IF;
END $$;

-- 7. Membership leave, rejoin (new member_id), and departed member check
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

DO $$
DECLARE
  v_group_id uuid := current_setting('bharde.test_group_id')::uuid;
  v_old_meera uuid := current_setting('bharde.meera_member_id')::uuid;
  v_rejoin jsonb;
  v_departed_blocked boolean := false;
BEGIN
  PERFORM public.rpc_leave_group(v_group_id, 'idem-leave-1');

  -- Departed member cannot create a ride
  BEGIN
    PERFORM public.rpc_create_ride(
      v_group_id, v_old_meera, 'Ghost Ride', now(), 1000, 'custom',
      jsonb_build_array(jsonb_build_object('member_id', v_old_meera, 'amount_paise', 1000)),
      'idem-ghost'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN
      v_departed_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_departed_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed member was allowed to create ride';
  END IF;

  -- Rejoining creates a NEW historical member_id
  v_rejoin := public.rpc_join_group_with_invite('JOIN-531', 'Meera Rejoined', 'idem-rejoin-1');
  IF (v_rejoin->>'member_id')::uuid = v_old_meera THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rejoin reused old member_id';
  END IF;
END $$;

ROLLBACK;
