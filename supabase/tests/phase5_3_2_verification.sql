-- ============================================================================
-- BHARDE. Phase 5.3.2 — Targeted Remediation Verification Script
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_3_2_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Seed synthetic auth users & profiles (service/postgres context)
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
VALUES
  ('aaaaaaaa-1111-1111-1111-111111111111', 'alice-532@example.com'),
  ('bbbbbbbb-2222-2222-2222-222222222222', 'bob-532@example.com'),
  ('cccccccc-3333-3333-3333-333333333333', 'carol-532@example.com'),
  ('dddddddd-4444-4444-4444-444444444444', 'outsider-532@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('aaaaaaaa-1111-1111-1111-111111111111', 'Alice', '+919811111111'),
  ('bbbbbbbb-2222-2222-2222-222222222222', 'Bob', '+919822222222'),
  ('cccccccc-3333-3333-3333-333333333333', 'Carol', '+919833333333'),
  ('dddddddd-4444-4444-4444-444444444444', 'Outsider', '+919844444444')
ON CONFLICT (id) DO NOTHING;

-- Alice creates group; Bob & Carol join via invite
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_res jsonb;
BEGIN
  v_res := public.rpc_create_group('Phase 5.3.2 Group', 'Remediation tests', '532-grp-1');
  PERFORM set_config('bharde.grp_id', (v_res->>'group_id'), true);
  PERFORM set_config('bharde.alice_id', (v_res->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.grp_id')::uuid,
  encode(digest('JOIN-532', 'sha256'), 'hex'),
  current_setting('bharde.alice_id')::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-532', NULL, '532-join-bob');
  PERFORM set_config('bharde.bob_id', (v_res->>'member_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-532', NULL, '532-join-carol');
  PERFORM set_config('bharde.carol_id', (v_res->>'member_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 2. Tests 1-4: Missing payer sentinel & explicit NULL validations
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1111-1111-1111-111111111111","role":"authenticated"}', true);

DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_missing_payer uuid := '99999999-9999-9999-9999-999999999999'::uuid;
  v_ok boolean;
  v_ride jsonb;
BEGIN
  -- Test 1: Missing payer produces PAYER_NOT_IN_GROUP (P0404), NOT record-not-assigned
  v_ok := false;
  BEGIN
    PERFORM public.rpc_create_ride(
      v_grp, v_missing_payer, 'Missing payer ride', now(), 1000, 'custom',
      jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 1000)),
      '532-missing-payer'
    );
  EXCEPTION WHEN SQLSTATE 'P0404' THEN
    IF SQLERRM LIKE '%PAYER_NOT_IN_GROUP%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: PAYER_NOT_IN_GROUP not raised';
  END IF;

  -- Test 2: NULL split_type produces INVALID_SPLIT_TYPE (P0400)
  v_ok := false;
  BEGIN
    PERFORM public.rpc_create_ride(
      v_grp, v_alice, 'Null split ride', now(), 1000, NULL,
      jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 1000)),
      '532-null-split'
    );
  EXCEPTION WHEN SQLSTATE 'P0400' THEN
    IF SQLERRM LIKE '%INVALID_SPLIT_TYPE%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: INVALID_SPLIT_TYPE not raised for NULL';
  END IF;

  -- Create a valid ride R1 (Alice paid ₹100; Bob owes ₹100) for payment/refund tests
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R1 Alice->Bob', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    '532-r1'
  );
  PERFORM set_config('bharde.r1_id', (v_ride->>'ride_id'), true);

  -- Create a valid ride R2 (Bob paid ₹80; Carol owes ₹80)
  v_ride := public.rpc_create_ride(
    v_grp, v_bob, 'R2 Bob->Carol', now(), 8000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', current_setting('bharde.carol_id')::uuid, 'amount_paise', 8000)),
    '532-r2'
  );
  PERFORM set_config('bharde.r2_id', (v_ride->>'ride_id'), true);

  -- Create a valid ride R3 (Alice paid ₹60; Carol owes ₹60)
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R3 Alice->Carol', now(), 6000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', current_setting('bharde.carol_id')::uuid, 'amount_paise', 6000)),
    '532-r3'
  );
  PERFORM set_config('bharde.r3_id', (v_ride->>'ride_id'), true);

  -- Create an active ride R4 (Alice paid ₹50; Bob owes ₹50) for S_PEND_PAYER so R1 can be
  -- legitimately cancelled for refund reporting without prematurely voiding S_PEND_PAYER.
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R4 Alice->Bob Pending', now(), 5000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 5000)),
    '532-r4'
  );
  PERFORM set_config('bharde.r4_id', (v_ride->>'ride_id'), true);

  -- Test 4: NULL p_new_role produces INVALID_ARGUMENTS (P0400)
  v_ok := false;
  BEGIN
    PERFORM public.rpc_change_member_role(v_grp, v_bob, NULL, '532-null-role');
  EXCEPTION WHEN SQLSTATE 'P0400' THEN
    IF SQLERRM LIKE '%INVALID_ARGUMENTS%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: INVALID_ARGUMENTS not raised for NULL p_new_role';
  END IF;
END $$;

-- Test 3: NULL payment_method produces INVALID_PAYMENT_METHOD (P0400)
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_ok boolean := false;
BEGIN
  BEGIN
    PERFORM public.rpc_report_payment(
      v_grp, v_alice, 5000, NULL,
      jsonb_build_array(jsonb_build_object(
        'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 5000
      )),
      NULL, '532-null-method'
    );
  EXCEPTION WHEN SQLSTATE 'P0400' THEN
    IF SQLERRM LIKE '%INVALID_PAYMENT_METHOD%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: INVALID_PAYMENT_METHOD not raised for NULL';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Setup CONFIRMED settlement & CONFIRMED refund + PENDING requests for F-01
-- ----------------------------------------------------------------------------
-- Bob reports confirmed payment S_CONF (₹40 of R1) and pending payment S_PEND_PAYER (₹30 of active R4)
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_r4 uuid := current_setting('bharde.r4_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 4000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 4000
    )),
    'Confirmed part', '532-s-conf-rep'
  );
  PERFORM set_config('bharde.s_conf_id', (v_res->>'settlement_id'), true);

  -- Also Bob reports PENDING settlement S_PEND_PAYER (₹30 of active R4)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 3000, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r4, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 3000
    )),
    'Pending payer leaves', '532-s-pend-payer'
  );
  PERFORM set_config('bharde.s_pend_payer_id', (v_res->>'settlement_id'), true);
END $$;

-- Alice confirms S_CONF, cancels R1 (Phase 5.7 RPC-002 requires ride cancellation before refunds;
-- S_CONF remains CONFIRMED), then reports CONFIRMED refund RF_CONF (₹10) and PENDING refund RF_PEND (₹10)
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1111-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_res jsonb;
BEGIN
  PERFORM public.rpc_confirm_payment(v_s_conf, '532-s-conf-ack');
  PERFORM public.rpc_cancel_ride(v_r1, '532-r1-cancel');

  v_res := public.rpc_report_refund(
    v_s_conf, 1000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Confirmed refund', '532-rf-conf-rep'
  );
  PERFORM set_config('bharde.rf_conf_id', (v_res->>'refund_id'), true);

  v_res := public.rpc_report_refund(
    v_s_conf, 1000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Pending refund', '532-rf-pend-rep'
  );
  PERFORM set_config('bharde.rf_pend_id', (v_res->>'refund_id'), true);
END $$;

-- Bob confirms RF_CONF
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
BEGIN
  PERFORM public.rpc_confirm_refund(current_setting('bharde.rf_conf_id')::uuid, '532-rf-conf-ack');
END $$;

-- Carol reports PENDING settlement S_PEND_RECIP (₹40 of R2 to Bob, where Bob is recipient)
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    v_grp, v_bob, 4000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r2, 'debtor_member_id', v_carol, 'creditor_member_id', v_bob, 'amount_paise', 4000
    )),
    'Pending recip leaves', '532-s-pend-recip'
  );
  PERFORM set_config('bharde.s_pend_recip_id', (v_res->>'settlement_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 4. Tests 5, 6, 8, 9, 10, 11, 13: Bob leaves group
--    - Bob is payer on S_PEND_PAYER (Test 5)
--    - Bob is recipient on S_PEND_RECIP (Test 6)
--    - Bob is refund receiver on RF_PEND (Test 8)
--    - S_CONF remains CONFIRMED (Test 9)
--    - RF_CONF remains CONFIRMED (Test 10)
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_res1 jsonb;
  v_res2 jsonb;
BEGIN
  v_res1 := public.rpc_leave_group(v_grp, '532-bob-leave');
  -- Test 13: Idempotency replay does not duplicate cleanup or notifications
  v_res2 := public.rpc_leave_group(v_grp, '532-bob-leave');
  IF v_res1 <> v_res2 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rpc_leave_group idempotency replay mismatch';
  END IF;
END $$;

-- Verify state as postgres
RESET ROLE;
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_pend_payer uuid := current_setting('bharde.s_pend_payer_id')::uuid;
  v_s_pend_recip uuid := current_setting('bharde.s_pend_recip_id')::uuid;
  v_rf_conf uuid := current_setting('bharde.rf_conf_id')::uuid;
  v_rf_pend uuid := current_setting('bharde.rf_pend_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_status text;
  v_alloc_state text;
  v_notif record;
  v_count integer;
BEGIN
  -- S_PEND_PAYER rejected & allocation released
  SELECT status INTO v_status FROM public.settlements WHERE id = v_s_pend_payer;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_PEND_PAYER status = %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.settlement_allocations WHERE settlement_id = v_s_pend_payer;
  IF v_alloc_state <> 'RELEASED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_PEND_PAYER alloc = %', v_alloc_state;
  END IF;

  -- S_PEND_RECIP rejected & allocation released
  SELECT status INTO v_status FROM public.settlements WHERE id = v_s_pend_recip;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_PEND_RECIP status = %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.settlement_allocations WHERE settlement_id = v_s_pend_recip;
  IF v_alloc_state <> 'RELEASED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_PEND_RECIP alloc = %', v_alloc_state;
  END IF;

  -- RF_PEND rejected & allocation released
  SELECT status INTO v_status FROM public.refunds WHERE id = v_rf_pend;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_PEND status = %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.refund_allocations WHERE refund_id = v_rf_pend;
  IF v_alloc_state <> 'RELEASED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_PEND alloc = %', v_alloc_state;
  END IF;

  -- S_CONF untouched (CONFIRMED)
  SELECT status INTO v_status FROM public.settlements WHERE id = v_s_conf;
  IF v_status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF altered to %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.settlement_allocations WHERE settlement_id = v_s_conf;
  IF v_alloc_state <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF alloc altered to %', v_alloc_state;
  END IF;

  -- RF_CONF untouched (CONFIRMED)
  SELECT status INTO v_status FROM public.refunds WHERE id = v_rf_conf;
  IF v_status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_CONF altered to %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.refund_allocations WHERE refund_id = v_rf_conf;
  IF v_alloc_state <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_CONF alloc altered to %', v_alloc_state;
  END IF;

  -- Test 11: Notification recipients & source-party identities
  SELECT * INTO v_notif FROM public.notifications
  WHERE settlement_id = v_s_pend_recip AND notification_type = 'PAYMENT_REJECTED';
  IF NOT FOUND
     OR v_notif.initiator_member_id <> v_carol
     OR v_notif.counterparty_member_id <> v_bob
     OR v_notif.notification_recipient_member_id <> v_carol
     OR v_notif.recipient_user_id <> 'cccccccc-3333-3333-3333-333333333333'::uuid THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_PEND_RECIP notification mismatch';
  END IF;

  SELECT * INTO v_notif FROM public.notifications
  WHERE refund_id = v_rf_pend AND notification_type = 'REFUND_REJECTED';
  IF NOT FOUND
     OR v_notif.initiator_member_id <> v_alice
     OR v_notif.counterparty_member_id <> v_bob
     OR v_notif.notification_recipient_member_id <> v_alice
     OR v_notif.recipient_user_id <> 'aaaaaaaa-1111-1111-1111-111111111111'::uuid THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_PEND notification mismatch';
  END IF;

  -- Verify no duplicate notifications created by idempotent replay
  SELECT count(*) INTO v_count FROM public.notifications
  WHERE settlement_id = v_s_pend_payer AND notification_type = 'PAYMENT_REJECTED';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 1 PAYMENT_REJECTED for S_PEND_PAYER, got %', v_count;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Test 7 & Test 12: Departure by refunding member via rpc_remove_group_member
--    + duplicate notification handling (ON CONFLICT DO NOTHING)
-- ----------------------------------------------------------------------------
-- First, Carol pays Alice ₹60 on R3 and Alice confirms it; then Carol is removed?
-- Better: Bob rejoins? No, let's have Carol pay Alice ₹60 on R3, Alice confirms,
-- Alice reports refund RF_CAROL_LEAVE, then we ALSO test refunding-member removal:
-- Alice is admin, so let's promote Carol to ADMIN, Carol removes Alice? Wait: Alice is refunder!
-- Even simpler: Carol is a member. Have Alice pay... no, Carol owes Alice ₹60 on R3.
-- Carol reports payment S_R3 (₹60) -> Alice confirms S_R3 -> Alice reports refund RF_R3 (₹20) ->
-- Carol promotes? No, Alice promotes Carol to ADMIN, then Carol removes Alice!
-- Then Alice is the refunding_member_id on RF_R3 (Test 7: departure by refunding member)!
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 6000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_carol, 'creditor_member_id', v_alice, 'amount_paise', 6000
    )),
    'R3 full', '532-s-r3-rep'
  );
  PERFORM set_config('bharde.s_r3_id', (v_res->>'settlement_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1111-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_s_r3 uuid := current_setting('bharde.s_r3_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_res jsonb;
BEGIN
  PERFORM public.rpc_confirm_payment(v_s_r3, '532-s-r3-ack');
  PERFORM public.rpc_cancel_ride(v_r3, '532-r3-cancel');
  v_res := public.rpc_report_refund(
    v_s_r3, 2000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_carol, 'creditor_member_id', v_alice, 'amount_paise', 2000
    )),
    'Pending refund by Alice', '532-rf-r3-rep'
  );
  PERFORM set_config('bharde.rf_r3_id', (v_res->>'refund_id'), true);
  PERFORM public.rpc_change_member_role(v_grp, v_carol, 'ADMIN', '532-promote-carol');
END $$;

-- Test 12: Pre-seed a REFUND_REJECTED notification for RF_R3 as postgres to prove ON CONFLICT DO NOTHING works
RESET ROLE;
INSERT INTO public.notifications (
  group_id, recipient_user_id, notification_type, refund_id,
  initiator_member_id, initiator_name_snapshot,
  counterparty_member_id, counterparty_name_snapshot,
  notification_recipient_member_id,
  amount_paise, note, status, resolved_at
) VALUES (
  current_setting('bharde.grp_id')::uuid,
  'aaaaaaaa-1111-1111-1111-111111111111'::uuid,
  'REFUND_REJECTED',
  current_setting('bharde.rf_r3_id')::uuid,
  current_setting('bharde.alice_id')::uuid, 'Alice',
  current_setting('bharde.carol_id')::uuid, 'Carol',
  current_setting('bharde.alice_id')::uuid,
  2000, 'Pre-existing notification', 'REJECTED', now()
);

-- Carol removes Alice -> Test 7 (refunding member departs) + Test 12 (no duplicate error)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
BEGIN
  PERFORM public.rpc_remove_group_member(v_grp, v_alice, '532-remove-alice');
END $$;

RESET ROLE;
DO $$
DECLARE
  v_rf_r3 uuid := current_setting('bharde.rf_r3_id')::uuid;
  v_status text;
  v_alloc_state text;
BEGIN
  SELECT status INTO v_status FROM public.refunds WHERE id = v_rf_r3;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_R3 status = %', v_status;
  END IF;
  SELECT allocation_state INTO v_alloc_state FROM public.refund_allocations WHERE refund_id = v_rf_r3;
  IF v_alloc_state <> 'RELEASED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_R3 alloc = %', v_alloc_state;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Test 14: Positive and Negative RLS + private function privilege checks
-- ----------------------------------------------------------------------------
-- Positive RLS: Carol (active) can see group and settlements
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.groups WHERE id = v_grp;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active member Carol cannot SELECT group';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.settlements WHERE group_id = v_grp;
  IF v_cnt < 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active member Carol cannot SELECT settlements';
  END IF;
END $$;

-- Negative RLS: Bob (departed) and Outsider cannot see group or settlements
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2222-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.groups WHERE id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed member Bob can still SELECT group';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.settlements WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed member Bob can still SELECT settlements';
  END IF;
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"dddddddd-4444-4444-4444-444444444444","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_cnt integer;
  v_denied boolean := false;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.groups WHERE id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider can SELECT group';
  END IF;

  -- Authenticated cannot execute private cleanup helper
  BEGIN
    PERFORM private.cleanup_pending_requests_for_departing_member(
      v_grp, current_setting('bharde.carol_id')::uuid, gen_random_uuid(), 'hack'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: authenticated could execute private cleanup helper';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. Test 15: Missing refund / original settlement defensive handling
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-3333-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_ok boolean := false;
BEGIN
  BEGIN
    PERFORM public.rpc_confirm_refund('88888888-8888-8888-8888-888888888888'::uuid, '532-missing-rf');
  EXCEPTION WHEN SQLSTATE 'P0404' THEN
    IF SQLERRM LIKE '%REFUND_NOT_FOUND%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: REFUND_NOT_FOUND not raised';
  END IF;

  v_ok := false;
  BEGIN
    PERFORM public.rpc_report_refund(
      '88888888-8888-8888-8888-888888888888'::uuid, 1000,
      jsonb_build_array(jsonb_build_object(
        'ride_id', current_setting('bharde.r3_id')::uuid,
        'debtor_member_id', current_setting('bharde.carol_id')::uuid,
        'creditor_member_id', current_setting('bharde.alice_id')::uuid,
        'amount_paise', 1000
      )),
      NULL, '532-missing-orig-s'
    );
  EXCEPTION WHEN SQLSTATE 'P0404' THEN
    IF SQLERRM LIKE '%ORIGINAL_SETTLEMENT_NOT_FOUND%' THEN
      v_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ORIGINAL_SETTLEMENT_NOT_FOUND not raised';
  END IF;
END $$;

RESET ROLE;
ROLLBACK;
