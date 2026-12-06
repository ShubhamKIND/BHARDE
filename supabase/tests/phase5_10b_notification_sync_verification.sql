-- ============================================================================
-- BHARDE. Phase 5.10B — Payment Notification Status Sync Verification
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_10b_notification_sync_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
-- Or bash:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/phase5_10b_notification_sync_verification.sql
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Seed synthetic auth users & profiles (service/postgres context)
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
VALUES
  ('aaaaaaaa-1001-4000-8000-000000000001', 'alice-510b@example.com'),
  ('bbbbbbbb-1002-4000-8000-000000000002', 'bob-510b@example.com'),
  ('cccccccc-1003-4000-8000-000000000003', 'outsider-510b@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('aaaaaaaa-1001-4000-8000-000000000001', 'Alice', '+919877777701'),
  ('bbbbbbbb-1002-4000-8000-000000000002', 'Bob', '+919877777702'),
  ('cccccccc-1003-4000-8000-000000000003', 'Outsider', '+919877777703')
ON CONFLICT (id) DO NOTHING;

-- Alice creates group; Bob joins
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_create_group('Phase 5.10B Group', 'Notification sync tests', '510b-grp-1');
  PERFORM set_config('bharde.grp_id', (v_res->>'group_id'), true);
  PERFORM set_config('bharde.alice_id', (v_res->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.grp_id')::uuid,
  encode(digest('JOIN-510B', 'sha256'), 'hex'),
  current_setting('bharde.alice_id')::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-1002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-510B', NULL, '510b-join-bob');
  PERFORM set_config('bharde.bob_id', (v_res->>'member_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 2. Alice creates rides R1, R2, R3 (Bob owes Alice ₹100 on each)
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_ride jsonb;
BEGIN
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R1 Confirm & Reject', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    '510b-r1'
  );
  PERFORM set_config('bharde.r1_id', (v_ride->>'ride_id'), true);

  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R2 Cancel Ride', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    '510b-r2'
  );
  PERFORM set_config('bharde.r2_id', (v_ride->>'ride_id'), true);

  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'R3 Missing Notif Tests', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    '510b-r3'
  );
  PERFORM set_config('bharde.r3_id', (v_ride->>'ride_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 3. Bob reports settlements S_CONF, S_REJ, S_CANCEL_CONF, S_CANCEL_PEND, S_MISS_CONF, S_MISS_REJ, S_MISS_CANCEL
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-1002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_r1 uuid := current_setting('bharde.r1_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_res jsonb;
BEGIN
  -- S_CONF: ₹40 on R1 (will be confirmed)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 4000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 4000
    )),
    'To confirm', '510b-s-conf'
  );
  PERFORM set_config('bharde.s_conf_id', (v_res->>'settlement_id'), true);

  -- S_REJ: ₹30 on R1 (will be rejected)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 3000, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 3000
    )),
    'To reject', '510b-s-rej'
  );
  PERFORM set_config('bharde.s_rej_id', (v_res->>'settlement_id'), true);

  -- S_CANCEL_CONF: ₹25 on R2 (confirmed BEFORE R2 cancellation; must stay untouched on cancel)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 2500, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r2, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 2500
    )),
    'Confirmed before cancel', '510b-s-cancel-conf'
  );
  PERFORM set_config('bharde.s_cancel_conf_id', (v_res->>'settlement_id'), true);

  -- S_CANCEL_PEND: ₹35 spanning R2 (₹20) + R1 (₹15) (still PENDING when R2 is cancelled)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 3500, 'MANUAL_UPI',
    jsonb_build_array(
      jsonb_build_object('ride_id', v_r2, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 2000),
      jsonb_build_object('ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1500)
    ),
    'Pending across R2+R1', '510b-s-cancel-pend'
  );
  PERFORM set_config('bharde.s_cancel_pend_id', (v_res->>'settlement_id'), true);

  -- S_MISS_CONF: ₹10 on R3 (notification deleted before confirm)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 1000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Missing notif confirm', '510b-s-miss-conf'
  );
  PERFORM set_config('bharde.s_miss_conf_id', (v_res->>'settlement_id'), true);

  -- S_MISS_REJ: ₹10 on R3 (notification deleted before reject)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 1000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Missing notif reject', '510b-s-miss-rej'
  );
  PERFORM set_config('bharde.s_miss_rej_id', (v_res->>'settlement_id'), true);

  -- S_MISS_CANCEL: ₹10 on R3 (notification deleted before R3 cancelled)
  v_res := public.rpc_report_payment(
    v_grp, v_alice, 1000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r3, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
    )),
    'Missing notif cancel', '510b-s-miss-cancel'
  );
  PERFORM set_config('bharde.s_miss_cancel_id', (v_res->>'settlement_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 4. Test 9a: Existing authorization checks (payer cannot self-confirm/reject)
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-1002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_rej uuid := current_setting('bharde.s_rej_id')::uuid;
  v_blocked boolean := false;
BEGIN
  BEGIN
    PERFORM public.rpc_confirm_payment(v_s_conf, '510b-self-conf');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%CONFIRMER_MUST_BE_RECIPIENT%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer was allowed to self-confirm S_CONF';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.rpc_reject_payment(v_s_rej, 'Self reject', '510b-self-rej');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%REJECTER_MUST_BE_RECIPIENT%' THEN v_blocked := true; ELSE RAISE; END IF;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer was allowed to self-reject S_REJ';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Tests 1, 2, 4, 5, 8: Confirm S_CONF, Reject S_REJ, Idempotency & Stale Retry
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_rej uuid := current_setting('bharde.s_rej_id')::uuid;
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_res1 jsonb;
  v_res2 jsonb;
  v_req_status text;
  v_req_resolved timestamptz;
  v_stale_blocked boolean;
BEGIN
  -- Test 1: Confirm S_CONF
  v_res1 := public.rpc_confirm_payment(v_s_conf, '510b-confirm-s-conf');
  IF v_res1->>'status' <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF status=%', v_res1->>'status';
  END IF;

  SELECT status, resolved_at INTO v_req_status, v_req_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_conf
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_req_status IS DISTINCT FROM 'CONFIRMED' OR v_req_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CONF PAYMENT_CONFIRMATION_REQUESTED expected CONFIRMED+resolved_at, got status=%, resolved_at=%',
      v_req_status, v_req_resolved;
  END IF;

  -- Test 8a: Idempotency replay (same key) returns cached result without side effects
  v_res2 := public.rpc_confirm_payment(v_s_conf, '510b-confirm-s-conf');
  IF v_res2 IS DISTINCT FROM v_res1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: confirm idempotency replay mismatch (% vs %)', v_res2, v_res1;
  END IF;

  -- Test 8b: Distinct key retry on already-CONFIRMED settlement raises P0409 SETTLEMENT_NOT_PENDING
  v_stale_blocked := false;
  BEGIN
    PERFORM public.rpc_confirm_payment(v_s_conf, '510b-confirm-s-conf-retry');
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = 'P0409' AND SQLERRM LIKE '%SETTLEMENT_NOT_PENDING%' THEN
      v_stale_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_stale_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: distinct-key confirm retry did not raise P0409';
  END IF;

  -- Test 2: Reject S_REJ with custom note
  v_res1 := public.rpc_reject_payment(v_s_rej, 'Amount not received', '510b-reject-s-rej');
  IF v_res1->>'status' <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_REJ status=%', v_res1->>'status';
  END IF;

  SELECT status, resolved_at INTO v_req_status, v_req_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_rej
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_req_status IS DISTINCT FROM 'REJECTED' OR v_req_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_REJ PAYMENT_CONFIRMATION_REQUESTED expected REJECTED+resolved_at, got status=%, resolved_at=%',
      v_req_status, v_req_resolved;
  END IF;

  -- Test 8c: Reject idempotency replay & stale confirm retry on rejected settlement
  v_res2 := public.rpc_reject_payment(v_s_rej, 'Amount not received', '510b-reject-s-rej');
  IF v_res2 IS DISTINCT FROM v_res1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: reject idempotency replay mismatch (% vs %)', v_res2, v_res1;
  END IF;

  v_stale_blocked := false;
  BEGIN
    PERFORM public.rpc_confirm_payment(v_s_rej, '510b-confirm-after-reject');
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = 'P0409' AND SQLERRM LIKE '%SETTLEMENT_NOT_PENDING%' THEN
      v_stale_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_stale_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: confirm after reject did not raise P0409';
  END IF;

  -- Confirm S_CANCEL_CONF before cancelling R2
  PERFORM public.rpc_confirm_payment(v_s_cancel_conf, '510b-confirm-s-cancel-conf');
END $$;

-- Deliberately age S_CANCEL_CONF's receiver notification resolved_at to a fixed past
-- timestamp (as postgres, since authenticated lacks UPDATE on resolved_at) so Test 6
-- detects any accidental resolved_at = now() overwrite inside the same transaction.
RESET ROLE;
DO $$
DECLARE
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_fixed_ts timestamptz := '2020-01-01T00:00:00Z'::timestamptz;
  v_rows integer;
BEGIN
  UPDATE public.notifications
  SET resolved_at = v_fixed_ts
  WHERE settlement_id = v_s_cancel_conf
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 1 row when aging S_CANCEL_CONF notification, got %', v_rows;
  END IF;
  PERFORM set_config('bharde.s_cancel_conf_orig_resolved_at', '2020-01-01T00:00:00Z', true);
END $$;

-- ----------------------------------------------------------------------------
-- 6. Tests 3, 6: Cancel Ride R2 -> Pending S_CANCEL_PEND resolved; Confirmed S_CANCEL_CONF untouched
-- ----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_s_cancel_pend uuid := current_setting('bharde.s_cancel_pend_id')::uuid;
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_orig_resolved_at timestamptz := current_setting('bharde.s_cancel_conf_orig_resolved_at')::timestamptz;
  v_res jsonb;
  v_req_status text;
  v_req_resolved timestamptz;
BEGIN
  v_res := public.rpc_cancel_ride(v_r2, '510b-cancel-r2');
  IF v_res->>'status' <> 'CANCELLED' OR (v_res->>'rejected_pending_settlements')::integer <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: R2 cancel result=%', v_res;
  END IF;

  -- Test 3: S_CANCEL_PEND receiver notification resolved to REJECTED
  SELECT status, resolved_at INTO v_req_status, v_req_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_cancel_pend
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_req_status IS DISTINCT FROM 'REJECTED' OR v_req_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CANCEL_PEND PAYMENT_CONFIRMATION_REQUESTED expected REJECTED+resolved_at, got status=%, resolved_at=%',
      v_req_status, v_req_resolved;
  END IF;

  -- Test 6: Already-CONFIRMED settlement S_CANCEL_CONF notification untouched (status and aged resolved_at)
  SELECT status, resolved_at INTO v_req_status, v_req_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_cancel_conf
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_req_status IS DISTINCT FROM 'CONFIRMED' OR v_req_resolved IS DISTINCT FROM v_orig_resolved_at THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CANCEL_CONF notification altered on ride cancel (status=%, resolved_at=% vs %)',
      v_req_status, v_req_resolved, v_orig_resolved_at;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. Test 7: Missing PAYMENT_CONFIRMATION_REQUESTED notifications still succeed cleanly
-- ----------------------------------------------------------------------------
RESET ROLE;
DELETE FROM public.notifications
WHERE settlement_id IN (
  current_setting('bharde.s_miss_conf_id')::uuid,
  current_setting('bharde.s_miss_rej_id')::uuid,
  current_setting('bharde.s_miss_cancel_id')::uuid
)
  AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_s_miss_conf uuid := current_setting('bharde.s_miss_conf_id')::uuid;
  v_s_miss_rej uuid := current_setting('bharde.s_miss_rej_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_res jsonb;
BEGIN
  v_res := public.rpc_confirm_payment(v_s_miss_conf, '510b-miss-conf');
  IF v_res->>'status' <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MISS_CONF confirm failed (%)', v_res;
  END IF;

  v_res := public.rpc_reject_payment(v_s_miss_rej, 'Missing notif reject ok', '510b-miss-rej');
  IF v_res->>'status' <> 'REJECTED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MISS_REJ reject failed (%)', v_res;
  END IF;

  v_res := public.rpc_cancel_ride(v_r3, '510b-cancel-r3');
  IF v_res->>'status' <> 'CANCELLED' OR (v_res->>'rejected_pending_settlements')::integer <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: R3 cancel with missing notif failed (%)', v_res;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 8. Test 9b: RLS visibility & protected-column UPDATE guarantees
-- ----------------------------------------------------------------------------
-- Receiver (Alice): sees her resolved PAYMENT_CONFIRMATION_REQUESTED rows, never payer rows; cannot directly UPDATE status/resolved_at
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-1001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_rej uuid := current_setting('bharde.s_rej_id')::uuid;
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_s_cancel_pend uuid := current_setting('bharde.s_cancel_pend_id')::uuid;
  v_cnt integer;
  v_status text;
  v_resolved timestamptz;
  v_denied boolean;
BEGIN
  -- Positive RLS assertion: Alice can read all 4 of her resolved PAYMENT_CONFIRMATION_REQUESTED notifications
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE group_id = v_grp
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_cnt <> 4 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: receiver Alice expected 4 PAYMENT_CONFIRMATION_REQUESTED rows via RLS, got %', v_cnt;
  END IF;

  SELECT status, resolved_at INTO v_status, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_conf
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_status IS DISTINCT FROM 'CONFIRMED' OR v_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice RLS read for S_CONF unexpected (status=%, resolved=%)', v_status, v_resolved;
  END IF;

  SELECT status, resolved_at INTO v_status, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_rej
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_status IS DISTINCT FROM 'REJECTED' OR v_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice RLS read for S_REJ unexpected (status=%, resolved=%)', v_status, v_resolved;
  END IF;

  SELECT status, resolved_at INTO v_status, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_cancel_conf
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_status IS DISTINCT FROM 'CONFIRMED' OR v_resolved IS DISTINCT FROM '2020-01-01T00:00:00Z'::timestamptz THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice RLS read for S_CANCEL_CONF unexpected (status=%, resolved=%)', v_status, v_resolved;
  END IF;

  SELECT status, resolved_at INTO v_status, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_cancel_pend
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_status IS DISTINCT FROM 'REJECTED' OR v_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice RLS read for S_CANCEL_PEND unexpected (status=%, resolved=%)', v_status, v_resolved;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id IN (v_s_conf, v_s_rej)
    AND notification_type IN ('PAYMENT_CONFIRMED', 'PAYMENT_REJECTED');
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: receiver Alice read payer terminal notification(s)';
  END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET status = 'PENDING_CONFIRMATION' WHERE settlement_id = v_s_conf;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: authenticated role allowed to update notifications.status directly';
  END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET resolved_at = NULL WHERE settlement_id = v_s_conf;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: authenticated role allowed to update notifications.resolved_at directly';
  END IF;
END $$;

-- Payer (Bob): sees PAYMENT_CONFIRMED / PAYMENT_REJECTED rows only, never receiver's PAYMENT_CONFIRMATION_REQUESTED
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-1002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_rej uuid := current_setting('bharde.s_rej_id')::uuid;
  v_s_cancel_pend uuid := current_setting('bharde.s_cancel_pend_id')::uuid;
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_s_miss_conf uuid := current_setting('bharde.s_miss_conf_id')::uuid;
  v_s_miss_rej uuid := current_setting('bharde.s_miss_rej_id')::uuid;
  v_s_miss_cancel uuid := current_setting('bharde.s_miss_cancel_id')::uuid;
  v_cnt integer;
  v_note text;
  v_status text;
  v_resolved timestamptz;
BEGIN
  -- Bob cannot see any PAYMENT_CONFIRMATION_REQUESTED rows
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE group_id = v_grp
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer Bob read % receiver confirmation request(s)', v_cnt;
  END IF;

  -- Test 4: Bob sees untouched PAYMENT_CONFIRMED for S_CONF
  SELECT status, resolved_at INTO v_status, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_conf
    AND notification_type = 'PAYMENT_CONFIRMED';
  IF v_status IS DISTINCT FROM 'CONFIRMED' OR v_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Bob PAYMENT_CONFIRMED for S_CONF unexpected (status=%, resolved=%)', v_status, v_resolved;
  END IF;

  -- Test 5: Bob sees untouched PAYMENT_REJECTED for S_REJ with rejection note intact
  SELECT status, note, resolved_at INTO v_status, v_note, v_resolved
  FROM public.notifications
  WHERE settlement_id = v_s_rej
    AND notification_type = 'PAYMENT_REJECTED';
  IF v_status IS DISTINCT FROM 'REJECTED' OR v_note IS DISTINCT FROM 'Amount not received' OR v_resolved IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Bob PAYMENT_REJECTED for S_REJ unexpected (status=%, note=%, resolved=%)', v_status, v_note, v_resolved;
  END IF;

  -- Bob sees PAYMENT_REJECTED for S_CANCEL_PEND, and zero PAYMENT_REJECTED for S_CANCEL_CONF
  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s_cancel_pend AND notification_type = 'PAYMENT_REJECTED';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Bob expected 1 PAYMENT_REJECTED for S_CANCEL_PEND, got %', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s_cancel_conf AND notification_type = 'PAYMENT_REJECTED';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unexpected PAYMENT_REJECTED created for already-CONFIRMED S_CANCEL_CONF';
  END IF;

  -- Missing receiver notification cases still generated payer terminal notifications
  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s_miss_conf AND notification_type = 'PAYMENT_CONFIRMED';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MISS_CONF missing PAYMENT_CONFIRMED'; END IF;

  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s_miss_rej AND notification_type = 'PAYMENT_REJECTED';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MISS_REJ missing PAYMENT_REJECTED'; END IF;

  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s_miss_cancel AND notification_type = 'PAYMENT_REJECTED';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_MISS_CANCEL missing PAYMENT_REJECTED'; END IF;
END $$;

-- Unrelated outsider sees zero rows
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-1003-4000-8000-000000000003","role":"authenticated"}', true);
DO $$
DECLARE v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE group_id = current_setting('bharde.grp_id')::uuid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read % notification(s)', v_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 9. Tests 4, 5, 6, 8, 10 (service/postgres context): Full table audit & financial invariants
-- ----------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_alice uuid := current_setting('bharde.alice_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_alice_user uuid := 'aaaaaaaa-1001-4000-8000-000000000001'::uuid;
  v_bob_user uuid := 'bbbbbbbb-1002-4000-8000-000000000002'::uuid;
  v_s_conf uuid := current_setting('bharde.s_conf_id')::uuid;
  v_s_rej uuid := current_setting('bharde.s_rej_id')::uuid;
  v_s_cancel_conf uuid := current_setting('bharde.s_cancel_conf_id')::uuid;
  v_s_cancel_pend uuid := current_setting('bharde.s_cancel_pend_id')::uuid;
  v_s_miss_rej uuid := current_setting('bharde.s_miss_rej_id')::uuid;
  v_s_miss_cancel uuid := current_setting('bharde.s_miss_cancel_id')::uuid;
  v_r2 uuid := current_setting('bharde.r2_id')::uuid;
  v_r3 uuid := current_setting('bharde.r3_id')::uuid;
  v_cnt integer;
  v_s_status text;
  v_sa_state text;
  v_alice_bal bigint;
  v_bob_bal bigint;
BEGIN
  -- Zero stale PENDING_CONFIRMATION rows remain in the group
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE group_id = v_grp
    AND status = 'PENDING_CONFIRMATION';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 0 PENDING_CONFIRMATION rows, found %', v_cnt;
  END IF;

  -- Exact recipient_user_id & status matrix for S_CONF and S_REJ (no duplicate rows)
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s_conf;
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 2 notification rows for S_CONF, got %', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s_conf
    AND notification_type = 'PAYMENT_CONFIRMED'
    AND recipient_user_id = v_bob_user
    AND notification_recipient_member_id = v_bob
    AND status = 'CONFIRMED';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer PAYMENT_CONFIRMED row corrupted for S_CONF';
  END IF;

  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s_rej;
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 2 notification rows for S_REJ, got %', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s_rej
    AND notification_type = 'PAYMENT_REJECTED'
    AND recipient_user_id = v_bob_user
    AND notification_recipient_member_id = v_bob
    AND status = 'REJECTED'
    AND note = 'Amount not received';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payer PAYMENT_REJECTED row corrupted for S_REJ';
  END IF;

  -- Receiver rows belong strictly to Alice
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE group_id = v_grp
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED'
    AND (recipient_user_id <> v_alice_user OR notification_recipient_member_id <> v_alice);
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: receiver notification has unexpected recipient';
  END IF;

  -- Check S_CANCEL_CONF status and allocation_state
  SELECT s.status, sa.allocation_state
  INTO v_s_status, v_sa_state
  FROM public.settlements s
  JOIN public.settlement_allocations sa ON sa.settlement_id = s.id
  WHERE s.id = v_s_cancel_conf;
  IF v_s_status <> 'CONFIRMED' OR v_sa_state <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CANCEL_CONF status=%, alloc=%', v_s_status, v_sa_state;
  END IF;

  -- Check S_CANCEL_PEND status and all multi-ride allocations released
  SELECT status INTO v_s_status FROM public.settlements WHERE id = v_s_cancel_pend;
  SELECT count(*) INTO v_cnt FROM public.settlement_allocations WHERE settlement_id = v_s_cancel_pend AND allocation_state = 'RELEASED';
  IF v_s_status <> 'REJECTED' OR v_cnt <> 2 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CANCEL_PEND status=%, released_allocs=%', v_s_status, v_cnt;
  END IF;

  -- Check ledger entry counts:
  -- 3 RIDE_CHARGE (10000 each)
  -- 2 RIDE_REVERSAL (R2, R3: 10000 each)
  -- 3 SETTLEMENT_CONFIRMED (S_CONF: 4000, S_CANCEL_CONF: 2500, S_MISS_CONF: 1000; 0 for rejected settlements)
  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE group_id = v_grp AND type = 'RIDE_CHARGE';
  IF v_cnt <> 3 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RIDE_CHARGE count=%', v_cnt; END IF;

  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE group_id = v_grp AND type = 'RIDE_REVERSAL' AND ride_id IN (v_r2, v_r3);
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: RIDE_REVERSAL count=%', v_cnt; END IF;

  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE group_id = v_grp AND type = 'SETTLEMENT_CONFIRMED';
  IF v_cnt <> 3 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: SETTLEMENT_CONFIRMED count=%', v_cnt; END IF;

  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE settlement_id IN (v_s_rej, v_s_cancel_pend, v_s_miss_rej, v_s_miss_cancel);
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rejected settlements produced ledger entries (%)', v_cnt; END IF;

  -- Zero-sum balances check matching src/utils/ledger.ts sign convention:
  --   RIDE_CHARGE / RIDE_REVERSAL:          balance[from] -= amount; balance[to] += amount
  --   SETTLEMENT_CONFIRMED / REFUNDED:      balance[from] += amount; balance[to] -= amount
  -- Active net: R1(10000) - confirmed(4000 + 2500 + 1000 = 7500) => Alice +2500, Bob -2500
  SELECT COALESCE(SUM(
           CASE
             WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND to_member_id = v_alice THEN amount_paise
             WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND from_member_id = v_alice THEN -amount_paise
             WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND from_member_id = v_alice THEN amount_paise
             WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND to_member_id = v_alice THEN -amount_paise
             ELSE 0
           END
         ), 0),
         COALESCE(SUM(
           CASE
             WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND to_member_id = v_bob THEN amount_paise
             WHEN type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND from_member_id = v_bob THEN -amount_paise
             WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND from_member_id = v_bob THEN amount_paise
             WHEN type IN ('SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED') AND to_member_id = v_bob THEN -amount_paise
             ELSE 0
           END
         ), 0)
  INTO v_alice_bal, v_bob_bal
  FROM public.ledger_entries
  WHERE group_id = v_grp;

  IF v_alice_bal <> 2500 OR v_bob_bal <> -2500 OR (v_alice_bal + v_bob_bal) <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unexpected balances (alice=%, bob=%)', v_alice_bal, v_bob_bal;
  END IF;
END $$;

ROLLBACK;
