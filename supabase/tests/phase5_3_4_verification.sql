-- ============================================================================
-- BHARDE. Phase 5.3.4 — Notification Column-Level UPDATE Privilege Verification
-- ============================================================================
-- Run inside a local PostgreSQL / Supabase DB via PowerShell:
--   Get-Content supabase/tests/phase5_3_4_verification.sql | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Seed synthetic auth users & profiles (service/postgres context)
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
VALUES
  ('11111111-1111-4444-1111-111111111111', 'alice-534@example.com'),
  ('22222222-2222-4444-2222-222222222222', 'bob-534@example.com'),
  ('33333333-3333-4444-3333-333333333333', 'carol-534@example.com'),
  ('44444444-4444-4444-4444-444444444444', 'outsider-534@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, display_name, phone)
VALUES
  ('11111111-1111-4444-1111-111111111111', 'Alice', '+919866666601'),
  ('22222222-2222-4444-2222-222222222222', 'Bob', '+919866666602'),
  ('33333333-3333-4444-3333-333333333333', 'Carol', '+919866666603'),
  ('44444444-4444-4444-4444-444444444444', 'Outsider', '+919866666604')
ON CONFLICT (id) DO NOTHING;

-- Alice creates group; Bob & Carol join
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4444-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_create_group('Phase 5.3.4 Group', 'Notification privilege tests', '534-grp-1');
  PERFORM set_config('bharde.grp_id', (v_res->>'group_id'), true);
  PERFORM set_config('bharde.alice_id', (v_res->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.grp_id')::uuid,
  encode(digest('JOIN-534', 'sha256'), 'hex'),
  current_setting('bharde.alice_id')::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-4444-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-534', NULL, '534-join-bob');
  PERFORM set_config('bharde.bob_id', (v_res->>'member_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"33333333-3333-4444-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-534', NULL, '534-join-carol');
  PERFORM set_config('bharde.carol_id', (v_res->>'member_id'), true);
END $$;

-- Alice creates Ride R1 (₹100, Bob owes ₹100)
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4444-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE v_ride jsonb;
BEGIN
  v_ride := public.rpc_create_ride(
    current_setting('bharde.grp_id')::uuid,
    current_setting('bharde.alice_id')::uuid,
    'R1 Alice->Bob', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', current_setting('bharde.bob_id')::uuid, 'amount_paise', 10000)),
    '534-r1'
  );
  PERFORM set_config('bharde.r1_id', (v_ride->>'ride_id'), true);
END $$;

-- Bob reports pending payment S1 (₹50) -> creates PAYMENT_CONFIRMATION_REQUESTED for Alice
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-4444-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_report_payment(
    current_setting('bharde.grp_id')::uuid,
    current_setting('bharde.alice_id')::uuid,
    5000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', current_setting('bharde.r1_id')::uuid,
      'debtor_member_id', current_setting('bharde.bob_id')::uuid,
      'creditor_member_id', current_setting('bharde.alice_id')::uuid,
      'amount_paise', 5000
    )),
    'Original note', '534-s1'
  );
  PERFORM set_config('bharde.s1_id', (v_res->>'settlement_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 2. Positive & Negative Column-Level UPDATE Tests (Active recipient: Alice)
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4444-1111-111111111111","role":"authenticated"}', true);
DO $$
DECLARE
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_bob uuid := current_setting('bharde.bob_id')::uuid;
  v_carol uuid := current_setting('bharde.carol_id')::uuid;
  v_rows integer;
  v_is_read boolean;
  v_read_at timestamptz;
  v_denied boolean;
BEGIN
  -- Positive 1 & 2: Alice updates is_read and read_at on her own notification
  UPDATE public.notifications
  SET is_read = true, read_at = now()
  WHERE settlement_id = v_s1
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice expected 1 updated row, got %', v_rows;
  END IF;

  SELECT is_read, read_at INTO v_is_read, v_read_at
  FROM public.notifications
  WHERE settlement_id = v_s1
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED';

  IF v_is_read IS DISTINCT FROM true OR v_read_at IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice is_read=%, read_at=%', v_is_read, v_read_at;
  END IF;

  -- Negative: protected columns must fail with insufficient_privilege (42501)
  v_denied := false;
  BEGIN
    UPDATE public.notifications SET notification_type = 'PAYMENT_CONFIRMED' WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notification_type UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET recipient_user_id = '33333333-3333-4444-3333-333333333333'::uuid WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: recipient_user_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET notification_recipient_member_id = v_carol WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notification_recipient_member_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET settlement_id = NULL WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: settlement_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET refund_id = gen_random_uuid() WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: refund_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET group_id = v_grp WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: group_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET note = 'Tampered note' WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: note UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET status = 'CONFIRMED' WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: status UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET amount_paise = 99999 WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: amount_paise UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET payment_method = 'MANUAL_UPI' WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: payment_method UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET initiator_member_id = v_bob WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: initiator_member_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET counterparty_member_id = v_carol WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: counterparty_member_id UPDATE was allowed'; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.notifications SET resolved_at = now() WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: resolved_at UPDATE was allowed'; END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Negative RLS Tests: Co-member (Carol) and Unrelated User (Outsider)
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"33333333-3333-4444-3333-333333333333","role":"authenticated"}', true);
DO $$
DECLARE
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_cnt integer;
  v_rows integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s1;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Carol read Alice notification';
  END IF;

  UPDATE public.notifications SET is_read = false, read_at = NULL WHERE settlement_id = v_s1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Carol updated Alice notification';
  END IF;
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}', true);
DO $$
DECLARE
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_cnt integer;
  v_rows integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.notifications WHERE settlement_id = v_s1;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read Alice notification';
  END IF;

  UPDATE public.notifications SET is_read = false, read_at = NULL WHERE settlement_id = v_s1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider updated Alice notification';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Departed member (Bob) notification read/update vs group financial isolation
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-4444-2222-222222222222","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.grp_id')::uuid;
  v_s1 uuid := current_setting('bharde.s1_id')::uuid;
  v_cnt integer;
  v_rows integer;
  v_denied boolean;
BEGIN
  -- Bob leaves group; S1 is auto-rejected and PAYMENT_REJECTED notification is created for Bob
  PERFORM public.rpc_leave_group(v_grp, '534-bob-leave');

  -- Departed Bob can read his own PAYMENT_REJECTED notification
  SELECT count(*) INTO v_cnt
  FROM public.notifications
  WHERE settlement_id = v_s1
    AND notification_type = 'PAYMENT_REJECTED'
    AND is_read = false;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob expected 1 unread PAYMENT_REJECTED, got %', v_cnt;
  END IF;

  -- Departed Bob can mark his own notification as read
  UPDATE public.notifications
  SET is_read = true, read_at = now()
  WHERE settlement_id = v_s1
    AND notification_type = 'PAYMENT_REJECTED';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob expected 1 updated row, got %', v_rows;
  END IF;

  -- Departed Bob still cannot update protected columns on his own notification
  v_denied := false;
  BEGIN
    UPDATE public.notifications SET note = 'Departed tamper' WHERE settlement_id = v_s1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob updated protected note column';
  END IF;

  -- Departed Bob cannot access group financial records
  SELECT count(*) INTO v_cnt FROM public.groups WHERE id = v_grp;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob read groups'; END IF;

  SELECT count(*) INTO v_cnt FROM public.rides WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob read rides'; END IF;

  SELECT count(*) INTO v_cnt FROM public.settlements WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob read settlements'; END IF;

  SELECT count(*) INTO v_cnt FROM public.refunds WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob read refunds'; END IF;

  SELECT count(*) INTO v_cnt FROM public.ledger_entries WHERE group_id = v_grp;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Bob read ledger_entries'; END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Dynamic column-level UPDATE privilege matrix assertion (authenticated)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_column text;
BEGIN
  IF NOT has_column_privilege(
    current_user, 'public.notifications', 'is_read', 'UPDATE'
  ) THEN
    RAISE EXCEPTION 'is_read UPDATE privilege missing';
  END IF;

  IF NOT has_column_privilege(
    current_user, 'public.notifications', 'read_at', 'UPDATE'
  ) THEN
    RAISE EXCEPTION 'read_at UPDATE privilege missing';
  END IF;

  FOR v_column IN
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'notifications'
      AND column_name NOT IN ('is_read', 'read_at')
  LOOP
    IF has_column_privilege(
      current_user,
      'public.notifications',
      v_column,
      'UPDATE'
    ) THEN
      RAISE EXCEPTION
        'Unexpected UPDATE privilege on notifications.%', v_column;
    END IF;
  END LOOP;
END $$;

RESET ROLE;
ROLLBACK;
