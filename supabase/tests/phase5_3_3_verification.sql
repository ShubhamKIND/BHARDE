-- ============================================================================
-- BHARDE. Phase 5.3.3 — Notification RLS & Multi-Allocation Verification
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_3_3_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Seed synthetic auth users & profiles (service/postgres context)
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
VALUES
  ('11111111-aaaa-1111-1111-111111111111', 'alice-533@example.com'),
  ('22222222-bbbb-2222-2222-222222222222', 'bob-533@example.com'),
  ('33333333-cccc-3333-3333-333333333333', 'carol-533@example.com'),
  ('44444444-dddd-4444-4444-444444444444', 'outsider-533@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('11111111-aaaa-1111-1111-111111111111', 'Alice', '+919855555501'),
  ('22222222-bbbb-2222-2222-222222222222', 'Bob', '+919855555502'),
  ('33333333-cccc-3333-3333-333333333333', 'Carol', '+919855555503'),
  ('44444444-dddd-4444-4444-444444444444', 'Outsider', '+919855555504')
ON CONFLICT (id) DO NOTHING;

-- Alice creates group; Bob & Carol join
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_create_group('Phase 5.3.3 Group', 'Notification & multi-alloc tests', '533-grp-1');
  PERFORM set_config('bharde.grp_id', (v_res->>'group_id'), true);
  PERFORM set_config('bharde.alice_id', (v_res->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.grp_id')::uuid,
  encode(digest('JOIN-533', 'sha256'), 'hex'),
  current_setting('bharde.alice_id')::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"22222222-bbbb-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-533', NULL, '533-join-bob');
  PERFORM set_config('bharde.bob_id', (v_res->>'member_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"33333333-cccc-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-533', NULL, '533-join-carol');
  PERFORM set_config('bharde.carol_id', (v_res->>'member_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 2. Create rides R1, R2, R3 and confirmed + multi-ride pending records
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_ride jsonb;
BEGIN
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R1 Alice->Bob', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    '533-r1'
  );
  PERFORM set_config('bharde.r1_id', (v_ride->>'ride_id'), true);

  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R2 Alice->Bob', now(), 8000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 8000)),
    '533-r2'
  );
  PERFORM set_config('bharde.r2_id', (v_ride->>'ride_id'), true);

  v_ride := public.rpc_create_ride(
    v_grp, v_bob, 'R3 Bob->Carol', now(), 6000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_carol, 'amount_paise', 6000)),
    '533-r3'
  );
  PERFORM set_config('bharde.r3_id', (v_ride->>'ride_id'), true);

  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R4 Alice->Carol', now(), 5000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_carol, 'amount_paise', 5000)),
    '533-r4'
  );
  PERFORM set_config('bharde.r4_id', (v_ride->>'ride_id'), true);

  -- R5 (Alice paid ₹40; Bob owes ₹40) is dedicated to S_CONF/RF_CONF/RF_PEND so R5 can be
  -- legitimately cancelled before refund reporting without voiding pending S_MULTI on R1+R2.
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R5 Alice->Bob Confirmed+Cancelled', now(), 4000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 4000)),
    '533-r5'
  );
  PERFORM set_config('bharde.r5_id', (v_ride->>'ride_id'), true);
END $$;

-- Bob reports S_CONF (₹40 on R5) and S_MULTI (₹90 across active R1 ₹50 + R2 ₹40)
SELECT set_config('request.jwt.claims', '{"sub":"22222222-bbbb-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_r5 uuid := current_setting('bharde.r5_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 4000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r5, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 4000
    )),
    'Confirmed payment', '533-s-conf'
  );
  PERFORM set_config('bharde.s_conf_id', (v_res->>'settlement_id'), true);

  v_res := public.rpc_report_payment(
    v_grp, v_alice, 9000, 'MANUAL_UPI',
    jsonb_build_array(
      jsonb_build_object('ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 5000),
      jsonb_build_object('ride_id', v_r2, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 4000)
    ),
    'Multi-ride pending', '533-s-multi'
  );
  PERFORM set_config('bharde.s_multi_id', (v_res->>'settlement_id'), true);
END $$;

-- Alice confirms S_CONF, cancels R5 (Phase 5.7 RPC-002 requires ride cancellation before refunds;
-- S_CONF remains CONFIRMED), then reports RF_CONF (₹10) and RF_PEND (₹10)
SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_r5 uuid := current_setting('bharde.r5_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_res jsonb;
BEGIN
  PERFORM public.rpc_confirm_payment(v_s_conf, '533-s-conf-ack');
  PERFORM public.rpc_cancel_ride(v_r5, '533-r5-cancel');

  v_res := public.rpc_report_refund(
    v_s_conf, 1000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r5, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Confirmed refund', '533-rf-conf'
  );
  PERFORM set_config('bharde.rf_conf_id', (v_res->>'refund_id'), true);

  v_res := public.rpc_report_refund(
    v_s_conf, 1000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r5, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Pending refund', '533-rf-pend'
  );
  PERFORM set_config('bharde.rf_pend_id', (v_res->>'refund_id'), true);
END $$;

-- Bob confirms RF_CONF
SELECT set_config('request.jwt.claims', '{"sub":"22222222-bbbb-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
BEGIN
  PERFORM public.rpc_confirm_refund(current_setting('bharde.rf_conf_id')::uuid, '533-rf-conf-ack');
END $$;

-- Carol reports S_RECIP (₹30 on R3 to Bob) and S_CAROL_ALICE (₹20 on R4 to Alice)
SELECT set_config('request.jwt.claims', '{"sub":"33333333-cccc-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_r4 uuid := current_setting('bharde.r4_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    v_grp, v_bob, 3000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_carol, 'creditor_member_id', v_bob, 'amount_paise', 3000
    )),
    'Pending to Bob', '533-s-recip'
  );
  PERFORM set_config('bharde.s_recip_id', (v_res->>'settlement_id'), true);

  v_res := public.rpc_report_payment(
    v_grp, v_alice, 2000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r4, 'debtor_member_id', v_carol, 'creditor_member_id', v_alice, 'amount_paise', 2000
    )),
    'Pending Carol->Alice', '533-s-carol-alice'
  );
  PERFORM set_config('bharde.s_carol_alice_id', (v_res->>'settlement_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 3. Tests 1, 4, 5: Active recipient read, unrelated read/update blocked
-- ----------------------------------------------------------------------------
-- Test 1: Active recipient Alice can read PAYMENT_CONFIRMATION_REQUESTED for S_MULTI
SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = current_setting('bharde.s_multi_id')::uuid
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active recipient Alice expected 1 notification, got %', v_cnt;
  END IF;
END $$;

-- Test 4 & 5: Unrelated user (Outsider) and another group member (Carol) cannot read or update Alice's notification
SELECT set_config('request.jwt.claims', '{"sub":"44444444-dddd-4444-4444-444444444444","role":"authenticated"}', true);
DO $$
DECLARE
  v_cnt integer;
  v_rows integer;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = current_setting('bharde.s_multi_id')::uuid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read % notification(s)', v_cnt;
  END IF;

  UPDATE public.notifications
  SET is_read = true, read_at = now()
  WHERE settlement_id = current_setting('bharde.s_multi_id')::uuid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider updated % notification(s)', v_rows;
  END IF;
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"33333333-cccc-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_cnt integer;
  v_rows integer;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = current_setting('bharde.s_multi_id')::uuid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Carol read Alice notification (% rows)', v_cnt;
  END IF;

  UPDATE public.notifications
  SET is_read = true, read_at = now()
  WHERE settlement_id = current_setting('bharde.s_multi_id')::uuid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Carol updated Alice notification (% rows)', v_rows;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Bob leaves group -> Tests 6, 7, 8, 9, 10
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"22222222-bbbb-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
BEGIN
  PERFORM public.rpc_leave_group(current_setting('bharde.grp_id')::uuid, '533-bob-leave');
END $$;

-- Verify DB state as postgres using aggregate assertions
RESET ROLE;
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_multi uuid := current_setting('bharde.s_multi_id')::uuid;
  v_s_recip uuid := current_setting('bharde.s_recip_id')::uuid;
  v_rf_conf uuid := current_setting('bharde.rf_conf_id')::uuid;
  v_rf_pend uuid := current_setting('bharde.rf_pend_id')::uuid;
  v_status text;
  v_total integer;
  v_released integer;
  v_non_released integer;
  v_confirmed integer;
  v_non_confirmed integer;
  v_ledger_cnt integer;
  v_ledger_sum bigint;
BEGIN
  -- Test 6 & 7: Multi-ride pending settlement rejected & all 2 RESERVED allocations RELEASED
  SELECT status INTO v_status FROM public.settlements WHERE id = v_s_multi;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MULTI status = %', v_status;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE allocation_state = 'RELEASED'),
    count(*) FILTER (WHERE allocation_state <> 'RELEASED')
  INTO v_total, v_released, v_non_released
  FROM public.settlement_allocations
  WHERE settlement_id = v_s_multi;

  IF v_total <> 2 OR v_released <> 2 OR v_non_released <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MULTI allocs total=%, released=%, non_released=%',
      v_total, v_released, v_non_released;
  END IF;

  -- S_RECIP rejected & all allocations RELEASED
  SELECT status INTO v_status FROM public.settlements WHERE id = v_s_recip;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_RECIP status = %', v_status;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE allocation_state = 'RELEASED'),
    count(*) FILTER (WHERE allocation_state <> 'RELEASED')
  INTO v_total, v_released, v_non_released
  FROM public.settlement_allocations
  WHERE settlement_id = v_s_recip;

  IF v_total <> 1 OR v_released <> 1 OR v_non_released <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_RECIP allocs total=%, released=%, non_released=%',
      v_total, v_released, v_non_released;
  END IF;

  -- RF_PEND rejected & all allocations RELEASED
  SELECT status INTO v_status FROM public.refunds WHERE id = v_rf_pend;
  IF v_status <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_PEND status = %', v_status;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE allocation_state = 'RELEASED'),
    count(*) FILTER (WHERE allocation_state <> 'RELEASED')
  INTO v_total, v_released, v_non_released
  FROM public.refund_allocations
  WHERE refund_id = v_rf_pend;

  IF v_total <> 1 OR v_released <> 1 OR v_non_released <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_PEND allocs total=%, released=%, non_released=%',
      v_total, v_released, v_non_released;
  END IF;

  -- Test 8: CONFIRMED allocations remain CONFIRMED
  SELECT
    count(*),
    count(*) FILTER (WHERE allocation_state = 'CONFIRMED'),
    count(*) FILTER (WHERE allocation_state <> 'CONFIRMED')
  INTO v_total, v_confirmed, v_non_confirmed
  FROM public.settlement_allocations
  WHERE settlement_id = v_s_conf;

  IF v_total <> 1 OR v_confirmed <> 1 OR v_non_confirmed <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF allocs total=%, confirmed=%, non_confirmed=%',
      v_total, v_confirmed, v_non_confirmed;
  END IF;

  SELECT
    count(*),
    count(*) FILTER (WHERE allocation_state = 'CONFIRMED'),
    count(*) FILTER (WHERE allocation_state <> 'CONFIRMED')
  INTO v_total, v_confirmed, v_non_confirmed
  FROM public.refund_allocations
  WHERE refund_id = v_rf_conf;

  IF v_total <> 1 OR v_confirmed <> 1 OR v_non_confirmed <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_CONF allocs total=%, confirmed=%, non_confirmed=%',
      v_total, v_confirmed, v_non_confirmed;
  END IF;

  -- Test 9: Confirmed ledger entries remain unchanged
  SELECT count(*), COALESCE(SUM(amount_paise), 0)
  INTO v_ledger_cnt, v_ledger_sum
  FROM public.ledger_entries
  WHERE settlement_id = v_s_conf AND type = 'SETTLEMENT_CONFIRMED';

  IF v_ledger_cnt <> 1 OR v_ledger_sum <> 4000 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF ledger cnt=%, sum=%', v_ledger_cnt, v_ledger_sum;
  END IF;

  SELECT count(*), COALESCE(SUM(amount_paise), 0)
  INTO v_ledger_cnt, v_ledger_sum
  FROM public.ledger_entries
  WHERE refund_id = v_rf_conf AND type = 'SETTLEMENT_REFUNDED';

  IF v_ledger_cnt <> 1 OR v_ledger_sum <> 1000 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RF_CONF ledger cnt=%, sum=%', v_ledger_cnt, v_ledger_sum;
  END IF;

  -- Test 10: Rejected pending settlement/refund requests produce zero ledger entries
  SELECT count(*) INTO v_ledger_cnt
  FROM public.ledger_entries
  WHERE settlement_id IN (v_s_multi, v_s_recip)
     OR refund_id = v_rf_pend;

  IF v_ledger_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 0 ledger entries for rejected requests, got %', v_ledger_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Tests 2, 3, 11: Departed recipient reads & marks own notification read,
--    group data remains inaccessible, and departed member cannot confirm
-- ----------------------------------------------------------------------------
-- Under Phase 5.7 RPC-004, rpc_report_refund rejects targeting departed Bob (RECEIVING_MEMBER_NOT_ACTIVE).
-- Create an active-member pending refund RF_ALICE_CAROL (on cancelled R6 after confirmed S_CAROL_R6)
-- so Test 11b verifies departed Bob cannot call rpc_confirm_refund on an active pending refund.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_r5 uuid := current_setting('bharde.r5_id')::uuid;
  v_res jsonb;
  v_inactive_blocked boolean := false;
BEGIN
  -- Verify Phase 5.7 RPC-004: post-departure refund to departed Bob is blocked
  BEGIN
    PERFORM public.rpc_report_refund(
      current_setting('bharde.s_conf_id')::uuid,
      1000,
      jsonb_build_array(jsonb_build_object(
        'ride_id', v_r5,
        'debtor_member_id', v_bob,
        'creditor_member_id', v_alice,
        'amount_paise', 1000
      )),
      'Post-departure refund to Bob blocked', '533-rf-departed-blocked'
    );
  EXCEPTION WHEN SQLSTATE 'P0409' THEN
    IF SQLERRM LIKE '%RECEIVING_MEMBER_NOT_ACTIVE%' THEN
      v_inactive_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_inactive_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rpc_report_refund to departed Bob did not raise RECEIVING_MEMBER_NOT_ACTIVE';
  END IF;

  v_res := public.rpc_create_ride(
    v_grp, v_alice, 'R6 Alice->Carol Refund Check', now(), 4000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_carol, 'amount_paise', 4000)),
    '533-r6'
  );
  PERFORM set_config('bharde.r6_id', (v_res->>'ride_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"33333333-cccc-3333-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    current_setting('bharde.grp_id')::uuid,
    current_setting('bharde.alice_id')::uuid,
    4000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', current_setting('bharde.r6_id')::uuid,
      'debtor_member_id', current_setting('bharde.carol_id')::uuid,
      'creditor_member_id', current_setting('bharde.alice_id')::uuid,
      'amount_paise', 4000
    )),
    'Carol R6 confirmed payment', '533-s-carol-r6'
  );
  PERFORM set_config('bharde.s_carol_r6_id', (v_res->>'settlement_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"11111111-aaaa-1111-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_r6 uuid := current_setting('bharde.r6_id')::uuid;
  v_s_carol_r6 uuid := current_setting('bharde.s_carol_r6_id')::uuid;
  v_res jsonb;
BEGIN
  PERFORM public.rpc_confirm_payment(v_s_carol_r6, '533-s-carol-r6-ack');
  PERFORM public.rpc_cancel_ride(v_r6, '533-r6-cancel');

  v_res := public.rpc_report_refund(
    v_s_carol_r6,
    1000,
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r6,
      'debtor_member_id', current_setting('bharde.carol_id')::uuid,
      'creditor_member_id', current_setting('bharde.alice_id')::uuid,
      'amount_paise', 1000
    )),
    'Post-departure active pending refund test', '533-rf-after-leave'
  );
  PERFORM set_config('bharde.rf_after_leave_id', (v_res->>'refund_id'), true);
END $$;

-- Now act as departed Bob
SELECT set_config('request.jwt.claims', '{"sub":"22222222-bbbb-2222-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_multi uuid := current_setting('bharde.s_multi_id')::uuid;
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_cnt integer;
  v_rows integer;
  v_is_read boolean;
  v_err_ok boolean;
BEGIN
  -- Test 2: Departed recipient Bob can read his own PAYMENT_REJECTED notification
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s_multi
    AND notification_type = 'PAYMENT_REJECTED'
    AND is_read = false;

  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob expected 1 unread PAYMENT_REJECTED, got %', v_cnt;
  END IF;

  -- Test 3: Departed recipient Bob can mark his own notification as read
  UPDATE public.notifications
  SET is_read = true, read_at = now()
  WHERE settlement_id = v_s_multi
    AND notification_type = 'PAYMENT_REJECTED';
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob expected 1 updated notification, got %', v_rows;
  END IF;

  SELECT is_read INTO v_is_read
  FROM public.notifications
  WHERE settlement_id = v_s_multi
    AND notification_type = 'PAYMENT_REJECTED';

  IF v_is_read IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notification is_read = %', v_is_read;
  END IF;

  -- Group data remains inaccessible to departed Bob
  SELECT count(*) INTO v_cnt FROM public.groups WHERE id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob accessed groups';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.settlements WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob accessed settlements';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob accessed ledger_entries';
  END IF;

  -- Test 11a: Departed Bob cannot confirm pending payment -> NOT_GROUP_MEMBER (P0403)
  v_err_ok := false;
  BEGIN
    PERFORM public.rpc_confirm_payment(current_setting('bharde.s_carol_alice_id')::uuid, '533-bob-confirm-pay');
  EXCEPTION WHEN SQLSTATE 'P0403' THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN
      v_err_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_err_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob confirm payment did not raise NOT_GROUP_MEMBER';
  END IF;

  -- Test 11b: Departed Bob cannot confirm pending refund -> NOT_GROUP_MEMBER (P0403)
  v_err_ok := false;
  BEGIN
    PERFORM public.rpc_confirm_refund(current_setting('bharde.rf_after_leave_id')::uuid, '533-bob-confirm-rf');
  EXCEPTION WHEN SQLSTATE 'P0403' THEN
    IF SQLERRM LIKE '%NOT_GROUP_MEMBER%' THEN
      v_err_ok := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_err_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob confirm refund did not raise NOT_GROUP_MEMBER';
  END IF;
END $$;

RESET ROLE;
ROLLBACK;
