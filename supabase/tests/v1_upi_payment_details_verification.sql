-- ============================================================================
-- BHARDE. V1 — SQL Verification Script for UPI Payment Details & Auth Hook
-- ============================================================================
-- Run inside a PostgreSQL / Supabase DB:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/v1_upi_payment_details_verification.sql
--
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- Verifies:
--   1. hook_before_user_created allows 'google' only, rejects 'phone'/'email'/'github'/null.
--   2. Google-only signup (profiles.phone IS NULL) provisions cleanly and manages
--      UPI ID and QR path independently without requiring mobile or UPI PIN.
--   3. user_payment_details normalization trigger and CHECK constraints.
--   4. Private 'upi-qr-codes' Storage bucket and storage.objects RLS policies.
--   5. Co-member SELECT vs non-member/departed-member isolation, write lockdown,
--      anon denial, and strict privacy of public.profiles.phone.
--   6. rpc_report_payment 8-arg signature snapshots MANUAL_UPI destinations cleanly,
--      leaves CASH NULL, preserves 7-arg idempotency, and keeps historical
--      settlement snapshots immutable after receiver edits or deletes UPI details.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Auth Hook ('google' allowed, 'phone'/'email'/'github'/missing rejected with 403)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_google jsonb;
  v_phone jsonb;
  v_email jsonb;
  v_github jsonb;
  v_missing jsonb;
BEGIN
  v_google := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"google"}}}'::jsonb);
  IF v_google <> '{}'::jsonb THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected google provider allowed, got %', v_google;
  END IF;

  v_phone := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"phone"}}}'::jsonb);
  IF (v_phone->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected phone provider 403, got %', v_phone;
  END IF;

  v_email := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"email"}}}'::jsonb);
  IF (v_email->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected email provider 403, got %', v_email;
  END IF;

  v_github := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"github"}}}'::jsonb);
  IF (v_github->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected github provider 403, got %', v_github;
  END IF;

  v_missing := public.hook_before_user_created('{}'::jsonb);
  IF (v_missing->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected missing provider 403, got %', v_missing;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Seed synthetic Google-only & phone users, verify schema, bucket & grants
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_upi_col text;
  v_qr_col text;
  v_bucket record;
  v_fn_count integer;
  v_alice_phone text;
BEGIN
  SELECT column_name INTO v_upi_col
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'settlements' AND column_name = 'recipient_upi_id_snapshot';

  SELECT column_name INTO v_qr_col
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'settlements' AND column_name = 'recipient_qr_path_snapshot';

  IF v_upi_col IS NULL OR v_qr_col IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: missing snapshot columns on public.settlements';
  END IF;

  SELECT id, public, file_size_limit, allowed_mime_types
  INTO v_bucket
  FROM storage.buckets
  WHERE id = 'upi-qr-codes';

  IF NOT FOUND OR v_bucket.public IS DISTINCT FROM false OR v_bucket.file_size_limit <> 2097152 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: upi-qr-codes bucket misconfigured (%)', v_bucket;
  END IF;

  IF NOT ('image/png' = ANY(v_bucket.allowed_mime_types) AND 'image/jpeg' = ANY(v_bucket.allowed_mime_types)) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: upi-qr-codes MIME allowlist unexpected (%)', v_bucket.allowed_mime_types;
  END IF;

  SELECT count(*) INTO v_fn_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'rpc_report_payment';

  IF v_fn_count <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected single non-overloaded rpc_report_payment, got %', v_fn_count;
  END IF;

  IF has_table_privilege('anon', 'public.user_payment_details', 'SELECT')
     OR has_table_privilege('anon', 'public.user_payment_details', 'INSERT')
     OR has_function_privilege('anon', 'private.shares_active_group_with(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: anon role has unexpected V1 privileges';
  END IF;

  IF NOT has_function_privilege('authenticated', 'public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: authenticated lacks EXECUTE on rpc_report_payment';
  END IF;

  -- Seed synthetic users:
  --   Alice: Google-only user (no phone number in auth.users or public.profiles)
  --   Bob: Active co-member with phone
  --   Carol: Co-member who later leaves the group
  --   Outsider: Authenticated user outside the group
  INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
  VALUES
    ('aaaaaaaa-2001-4000-8000-000000000001', 'alice-v1@example.com', '{"provider":"google"}'::jsonb, '{"name":"Alice Google"}'::jsonb),
    ('bbbbbbbb-2002-4000-8000-000000000002', 'bob-v1@example.com', '{"provider":"phone"}'::jsonb, '{"display_name":"Bob Phone"}'::jsonb),
    ('cccccccc-2003-4000-8000-000000000003', 'carol-v1@example.com', '{"provider":"google"}'::jsonb, '{"name":"Carol Google"}'::jsonb),
    ('dddddddd-2004-4000-8000-000000000004', 'outsider-v1@example.com', '{"provider":"google"}'::jsonb, '{"name":"Outsider"}'::jsonb)
  ON CONFLICT (id) DO NOTHING;

  -- Confirm handle_new_user provisioned Alice cleanly with phone IS NULL
  SELECT phone INTO v_alice_phone
  FROM public.profiles
  WHERE id = 'aaaaaaaa-2001-4000-8000-000000000001';

  IF NOT FOUND OR v_alice_phone IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected auto-provisioned Google profile for Alice with NULL phone, got phone=%', v_alice_phone;
  END IF;

  UPDATE public.profiles SET phone = '+919800000202' WHERE id = 'bbbbbbbb-2002-4000-8000-000000000002';
END $$;

-- ----------------------------------------------------------------------------
-- 3. Group & ride setup (Alice creates group; Bob & Carol join; Bob owes Alice)
-- ----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-2001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_create_group('V1 UPI Test Group', 'UPI payment details verification', 'v1-upi-grp-1');
  PERFORM set_config('bharde.v1_grp_id', (v_res->>'group_id'), true);
  PERFORM set_config('bharde.v1_alice_id', (v_res->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.v1_grp_id')::uuid,
  encode(digest('JOIN-V1-UPI', 'sha256'), 'hex'),
  current_setting('bharde.v1_alice_id')::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-V1-UPI', NULL, 'v1-upi-join-bob');
  PERFORM set_config('bharde.v1_bob_id', (v_res->>'member_id'), true);
END $$;

SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-2003-4000-8000-000000000003","role":"authenticated"}', true);
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-V1-UPI', NULL, 'v1-upi-join-carol');
  PERFORM set_config('bharde.v1_carol_id', (v_res->>'member_id'), true);
END $$;

-- Alice creates active ride R1 (Bob owes Alice ₹100)
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-2001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.v1_grp_id')::uuid;
  v_alice uuid := current_setting('bharde.v1_alice_id')::uuid;
  v_bob uuid := current_setting('bharde.v1_bob_id')::uuid;
  v_ride jsonb;
BEGIN
  v_ride := public.rpc_create_ride(
    v_grp, v_alice, 'V1 UPI Airport Ride', now(), 10000, 'custom',
    jsonb_build_array(jsonb_build_object('member_id', v_bob, 'amount_paise', 10000)),
    'v1-upi-r1'
  );
  PERFORM set_config('bharde.v1_r1_id', (v_ride->>'ride_id'), true);
END $$;

-- ----------------------------------------------------------------------------
-- 4. Google-only user manages UPI ID & QR path independently + validation checks
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-2001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-2001-4000-8000-000000000001'::uuid;
  v_bob_uid uuid := 'bbbbbbbb-2002-4000-8000-000000000002'::uuid;
  v_row public.user_payment_details%ROWTYPE;
  v_profile public.profiles%ROWTYPE;
  v_rejected boolean;
BEGIN
  -- 4a. UPI ID only (mixed case & whitespace normalized; no QR path, no mobile, no UPI PIN)
  INSERT INTO public.user_payment_details (user_id, upi_id, upi_qr_path)
  VALUES (v_alice_uid, '  Alice.Pay@OkAxis  ', NULL)
  RETURNING * INTO v_row;

  IF v_row.upi_id IS DISTINCT FROM 'alice.pay@okaxis' OR v_row.upi_qr_path IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: UPI-only insert normalization failed (upi_id=%, qr=%)', v_row.upi_id, v_row.upi_qr_path;
  END IF;

  -- Confirm public.profiles remained unchanged (phone still NULL)
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_alice_uid;
  IF v_profile.phone IS NOT NULL OR v_profile.display_name <> 'Alice Google' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: profiles altered unexpectedly (name=%, phone=%)', v_profile.display_name, v_profile.phone;
  END IF;

  -- 4b. QR path only (upi_id cleared independently)
  UPDATE public.user_payment_details
  SET upi_id = NULL, upi_qr_path = v_alice_uid::text || '/qr-only.png'
  WHERE user_id = v_alice_uid
  RETURNING * INTO v_row;

  IF v_row.upi_id IS NOT NULL OR v_row.upi_qr_path IS DISTINCT FROM (v_alice_uid::text || '/qr-only.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: QR-only update failed (upi_id=%, qr=%)', v_row.upi_id, v_row.upi_qr_path;
  END IF;

  -- 4c. Invalid UPI IDs rejected by CHECK constraint
  v_rejected := false;
  BEGIN
    UPDATE public.user_payment_details SET upi_id = 'invalid..dots@okaxis' WHERE user_id = v_alice_uid;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: consecutive dots UPI ID bypassed constraint';
  END IF;

  v_rejected := false;
  BEGIN
    UPDATE public.user_payment_details SET upi_id = 'not-a-upi' WHERE user_id = v_alice_uid;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: invalid UPI ID bypassed constraint';
  END IF;

  -- 4d. Invalid QR path rejected by CHECK constraint
  v_rejected := false;
  BEGIN
    UPDATE public.user_payment_details SET upi_qr_path = '../escape/qr.png' WHERE user_id = v_alice_uid;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: traversal QR path bypassed constraint';
  END IF;

  -- 4e. Both UPI ID and QR path set for snapshot & storage RLS tests
  UPDATE public.user_payment_details
  SET upi_id = 'alice.snapshot@okaxis',
      upi_qr_path = v_alice_uid::text || '/qr-snap.png'
  WHERE user_id = v_alice_uid;

  -- 4f. Storage object upload by owner succeeds; cross-user folder upload fails RLS (42501)
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
  VALUES ('upi-qr-codes', v_alice_uid::text || '/qr-snap.png', v_alice_uid, v_alice_uid::text);

  v_rejected := false;
  BEGIN
    INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('upi-qr-codes', v_bob_uid::text || '/spoof.png', v_alice_uid, v_alice_uid::text);
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: owner allowed to upload QR into another user folder';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. RLS Isolation: Active co-member vs Outsider vs Departed member + phone privacy
-- ----------------------------------------------------------------------------
-- 5a. Active co-member Bob: can SELECT Alice's UPI & QR object; CANNOT write them; CANNOT read Alice's profile
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-2001-4000-8000-000000000001'::uuid;
  v_cnt integer;
  v_rows integer;
  v_upi text;
  v_qr text;
  v_blocked boolean;
BEGIN
  SELECT upi_id, upi_qr_path INTO v_upi, v_qr
  FROM public.user_payment_details
  WHERE user_id = v_alice_uid;

  IF v_upi IS DISTINCT FROM 'alice.snapshot@okaxis' OR v_qr IS DISTINCT FROM (v_alice_uid::text || '/qr-snap.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active co-member Bob could not read Alice UPI details (upi=%, qr=%)', v_upi, v_qr;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM storage.objects
  WHERE bucket_id = 'upi-qr-codes' AND name = v_alice_uid::text || '/qr-snap.png';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active co-member Bob could not SELECT Alice QR storage object';
  END IF;

  -- Co-member cannot view other users' profiles (keeps phone private)
  SELECT count(*) INTO v_cnt
  FROM public.profiles
  WHERE id <> 'bbbbbbbb-2002-4000-8000-000000000002'::uuid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Bob read % non-self profile rows', v_cnt;
  END IF;

  -- Co-member cannot update/delete/insert Alice's user_payment_details
  UPDATE public.user_payment_details SET upi_id = 'hijack@okaxis' WHERE user_id = v_alice_uid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Bob updated Alice user_payment_details';
  END IF;

  DELETE FROM public.user_payment_details WHERE user_id = v_alice_uid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Bob deleted Alice user_payment_details';
  END IF;

  v_blocked := false;
  BEGIN
    INSERT INTO public.user_payment_details (user_id, upi_id) VALUES (v_alice_uid, 'hijack@okaxis');
  EXCEPTION WHEN insufficient_privilege THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Bob inserted user_payment_details for Alice';
  END IF;

  -- Co-member cannot update or delete Alice's QR storage object
  UPDATE storage.objects SET name = v_alice_uid::text || '/tampered.png'
  WHERE bucket_id = 'upi-qr-codes' AND name = v_alice_uid::text || '/qr-snap.png';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Bob updated Alice QR storage object';
  END IF;

  PERFORM set_config('storage.allow_delete_query', 'true', true);
  DELETE FROM storage.objects
  WHERE bucket_id = 'upi-qr-codes' AND name = v_alice_uid::text || '/qr-snap.png';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM set_config('storage.allow_delete_query', 'false', true);
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: co-member Bob deleted Alice QR storage object';
  END IF;
END $$;

-- 5b. Outsider: zero access to Alice's user_payment_details, storage.objects, or profiles
SELECT set_config('request.jwt.claims', '{"sub":"dddddddd-2004-4000-8000-000000000004","role":"authenticated"}', true);
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-2001-4000-8000-000000000001'::uuid;
  v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.user_payment_details WHERE user_id = v_alice_uid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read Alice user_payment_details (% rows)', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM storage.objects
  WHERE bucket_id = 'upi-qr-codes' AND name = v_alice_uid::text || '/qr-snap.png';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read Alice QR storage object (% rows)', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM public.profiles
  WHERE id <> 'dddddddd-2004-4000-8000-000000000004'::uuid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: outsider read % non-self profile rows', v_cnt;
  END IF;
END $$;

-- 5c. Carol reads while active, then loses access immediately upon leaving group
SELECT set_config('request.jwt.claims', '{"sub":"cccccccc-2003-4000-8000-000000000003","role":"authenticated"}', true);
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-2001-4000-8000-000000000001'::uuid;
  v_grp uuid := current_setting('bharde.v1_grp_id')::uuid;
  v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.user_payment_details WHERE user_id = v_alice_uid;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: active Carol expected 1 UPI row, got %', v_cnt;
  END IF;

  PERFORM public.rpc_leave_group(v_grp, 'v1-upi-carol-leave');

  SELECT count(*) INTO v_cnt FROM public.user_payment_details WHERE user_id = v_alice_uid;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Carol still read Alice UPI row (% rows)', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt
  FROM storage.objects
  WHERE bucket_id = 'upi-qr-codes' AND name = v_alice_uid::text || '/qr-snap.png';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: departed Carol still read Alice QR object (% rows)', v_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Historical Settlement Snapshots & Immutability across Edits/Deletions
-- ----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-2002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_grp uuid := current_setting('bharde.v1_grp_id')::uuid;
  v_alice uuid := current_setting('bharde.v1_alice_id')::uuid;
  v_bob uuid := current_setting('bharde.v1_bob_id')::uuid;
  v_r1 uuid := current_setting('bharde.v1_r1_id')::uuid;
  v_alice_uid text := 'aaaaaaaa-2001-4000-8000-000000000001';
  v_res_cash jsonb;
  v_res_upi_auto jsonb;
  v_res_upi_replay jsonb;
  v_res_upi_custom jsonb;
  v_bad_upi boolean := false;
BEGIN
  -- 6a. CASH settlement leaves snapshots NULL (7-arg default)
  v_res_cash := public.rpc_report_payment(
    v_grp, v_alice, 2000, 'CASH',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 2000
    )),
    'Cash payment', 'v1-upi-s-cash'
  );
  IF v_res_cash->>'recipient_upi_id_snapshot' IS NOT NULL OR v_res_cash->>'recipient_qr_path_snapshot' IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: CASH settlement recorded non-null UPI/QR snapshot (%)', v_res_cash;
  END IF;
  PERFORM set_config('bharde.v1_s_cash', (v_res_cash->>'settlement_id'), true);

  -- 6b. MANUAL_UPI (7-arg call) snapshots receiver saved UPI ID + QR path + preserves idempotency
  v_res_upi_auto := public.rpc_report_payment(
    v_grp, v_alice, 3000, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 3000
    )),
    'UPI auto snapshot', 'v1-upi-s-auto'
  );
  IF v_res_upi_auto->>'recipient_upi_id_snapshot' IS DISTINCT FROM 'alice.snapshot@okaxis'
     OR v_res_upi_auto->>'recipient_qr_path_snapshot' IS DISTINCT FROM (v_alice_uid || '/qr-snap.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: MANUAL_UPI auto snapshot mismatch (%)', v_res_upi_auto;
  END IF;
  PERFORM set_config('bharde.v1_s_auto', (v_res_upi_auto->>'settlement_id'), true);

  -- Idempotency replay on 7-arg call
  v_res_upi_replay := public.rpc_report_payment(
    v_grp, v_alice, 3000, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 3000
    )),
    'UPI auto snapshot', 'v1-upi-s-auto'
  );
  IF v_res_upi_replay IS DISTINCT FROM v_res_upi_auto THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: idempotency replay mismatch (% vs %)', v_res_upi_replay, v_res_upi_auto;
  END IF;

  -- 6c. MANUAL_UPI (8-arg call with explicit p_recipient_upi_id) normalizes override and keeps QR snapshot
  v_res_upi_custom := public.rpc_report_payment(
    v_grp, v_alice, 2500, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 2500
    )),
    'UPI explicit override', 'v1-upi-s-custom', '  Alice.Custom@OKHDFCBANK  '
  );
  IF v_res_upi_custom->>'recipient_upi_id_snapshot' IS DISTINCT FROM 'alice.custom@okhdfcbank'
     OR v_res_upi_custom->>'recipient_qr_path_snapshot' IS DISTINCT FROM (v_alice_uid || '/qr-snap.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: MANUAL_UPI explicit override snapshot mismatch (%)', v_res_upi_custom;
  END IF;
  PERFORM set_config('bharde.v1_s_custom', (v_res_upi_custom->>'settlement_id'), true);

  -- 6d. Invalid p_recipient_upi_id raises P0400 INVALID_UPI_ID
  BEGIN
    PERFORM public.rpc_report_payment(
      v_grp, v_alice, 1000, 'MANUAL_UPI',
      jsonb_build_array(jsonb_build_object(
        'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 1000
      )),
      'Bad UPI', 'v1-upi-s-bad', 'bad-upi'
    );
  EXCEPTION WHEN SQLSTATE 'P0400' THEN
    IF SQLERRM LIKE '%INVALID_UPI_ID%' THEN
      v_bad_upi := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_bad_upi THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: invalid p_recipient_upi_id did not raise INVALID_UPI_ID';
  END IF;
END $$;

-- Alice modifies and then deletes her user_payment_details; snapshots MUST stay immutable
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-2001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-2001-4000-8000-000000000001'::uuid;
  v_s_cash uuid := current_setting('bharde.v1_s_cash')::uuid;
  v_s_auto uuid := current_setting('bharde.v1_s_auto')::uuid;
  v_s_custom uuid := current_setting('bharde.v1_s_custom')::uuid;
  v_snap record;
  v_profile public.profiles%ROWTYPE;
BEGIN
  UPDATE public.user_payment_details
  SET upi_id = 'alice.updated@oksbi',
      upi_qr_path = v_alice_uid::text || '/qr-v2.png'
  WHERE user_id = v_alice_uid;

  DELETE FROM public.user_payment_details
  WHERE user_id = v_alice_uid;

  SELECT recipient_upi_id_snapshot, recipient_qr_path_snapshot INTO v_snap
  FROM public.settlements WHERE id = v_s_cash;
  IF v_snap.recipient_upi_id_snapshot IS NOT NULL OR v_snap.recipient_qr_path_snapshot IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: CASH settlement snapshot mutated';
  END IF;

  SELECT recipient_upi_id_snapshot, recipient_qr_path_snapshot INTO v_snap
  FROM public.settlements WHERE id = v_s_auto;
  IF v_snap.recipient_upi_id_snapshot IS DISTINCT FROM 'alice.snapshot@okaxis'
     OR v_snap.recipient_qr_path_snapshot IS DISTINCT FROM (v_alice_uid::text || '/qr-snap.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_AUTO historical snapshot mutated after edit/delete (%)', v_snap;
  END IF;

  SELECT recipient_upi_id_snapshot, recipient_qr_path_snapshot INTO v_snap
  FROM public.settlements WHERE id = v_s_custom;
  IF v_snap.recipient_upi_id_snapshot IS DISTINCT FROM 'alice.custom@okhdfcbank'
     OR v_snap.recipient_qr_path_snapshot IS DISTINCT FROM (v_alice_uid::text || '/qr-snap.png') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: S_CUSTOM historical snapshot mutated after edit/delete (%)', v_snap;
  END IF;

  -- Confirm Alice profile remains completely untouched
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_alice_uid;
  IF v_profile.display_name <> 'Alice Google' OR v_profile.phone IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice profile corrupted after UPI deletion (name=%, phone=%)',
      v_profile.display_name, v_profile.phone;
  END IF;
END $$;

RESET ROLE;
ROLLBACK;
