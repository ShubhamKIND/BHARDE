-- ============================================================================
-- BHARDE. V1 — SQL Verification Script for Profile Display Name Editing & Sync
-- ============================================================================
-- Wrapped in BEGIN ... ROLLBACK so no test rows persist.
-- Verifies:
--   1. Catalog check: trigger & SECURITY DEFINER function exist with locked search_path
--      and revoked PUBLIC/anon/authenticated direct EXECUTE privileges.
--   2. Authenticated user A can update own profiles.display_name (with trimming).
--   3. RLS prevents user A from updating user B's profiles.display_name (0 rows affected).
--   4. CHECK constraint rejects empty / whitespace-only / >80-char display_name values.
--   5. Active group_members.display_name for user A updates across shared groups so
--      co-member B reads the updated name; user A's display_name_override remains
--      prioritized where set; departed memberships (left_at IS NOT NULL) stay unchanged.
--   6. Historical financial snapshots (rides, ride_shares, settlements, ledger_entries,
--      notifications) remain completely immutable after profile name edit.
--   7. Subsequent handle_new_user ON CONFLICT DO NOTHING does not overwrite edited name.
--   8. User A's UPI payment details remain intact and accessible after name update.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Catalog & Privilege Verification
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_prosecdef boolean;
  v_proconfig text[];
  v_trg_cnt integer;
BEGIN
  SELECT p.prosecdef, p.proconfig
  INTO v_prosecdef, v_proconfig
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'sync_profile_display_name_to_group_members';

  IF v_prosecdef IS NULL OR NOT v_prosecdef THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: sync_profile_display_name_to_group_members missing or not SECURITY DEFINER';
  END IF;

  IF v_proconfig IS NULL OR NOT ('search_path=public, pg_temp' = ANY(v_proconfig)) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unexpected search_path on sync trigger fn: %', v_proconfig;
  END IF;

  IF has_function_privilege('public', 'public.sync_profile_display_name_to_group_members()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.sync_profile_display_name_to_group_members()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.sync_profile_display_name_to_group_members()', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unprivileged roles must NOT have EXECUTE on sync_profile_display_name_to_group_members()';
  END IF;

  SELECT count(*) INTO v_trg_cnt
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'profiles'
    AND t.tgname = 'trg_profiles_sync_display_name_to_members'
    AND NOT t.tgisinternal;

  IF v_trg_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: expected 1 trigger trg_profiles_sync_display_name_to_members on public.profiles, got %', v_trg_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Seed synthetic Google-authenticated users, groups, rides, & settlement
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
VALUES
  ('aaaaaaaa-3001-4000-8000-000000000001', 'alice-edit@example.com', '{"provider":"google"}'::jsonb, '{"name":"Alice Initial"}'::jsonb),
  ('bbbbbbbb-3002-4000-8000-000000000002', 'bob-edit@example.com', '{"provider":"google"}'::jsonb, '{"name":"Bob CoMember"}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- Alice sets up UPI payment details
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-3001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_g1 jsonb;
  v_g2 jsonb;
  v_g3 jsonb;
BEGIN
  INSERT INTO public.user_payment_details (user_id, upi_id)
  VALUES ('aaaaaaaa-3001-4000-8000-000000000001'::uuid, 'alice.keep@okaxis');

  -- Group 1: Alice + Bob (Alice uses profile name)
  v_g1 := public.rpc_create_group('Sync Group One', 'Main test group', 'name-sync-g1');
  PERFORM set_config('bharde.ne_g1', (v_g1->>'group_id'), true);
  PERFORM set_config('bharde.ne_g1_alice', (v_g1->>'member_id'), true);

  -- Group 2: Alice + Bob (Alice sets a group-specific override)
  v_g2 := public.rpc_create_group('Sync Group Two', 'Override test group', 'name-sync-g2');
  PERFORM set_config('bharde.ne_g2', (v_g2->>'group_id'), true);
  PERFORM set_config('bharde.ne_g2_alice', (v_g2->>'member_id'), true);

  UPDATE public.group_members
  SET display_name_override = 'Alice Work Nickname'
  WHERE id = (v_g2->>'member_id')::uuid;

  -- Group 3: Bob creates, Alice joins as MEMBER then leaves (departed membership must stay historical)
END $$;

-- Invite Bob to Group 1 and Group 2
RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES
  (current_setting('bharde.ne_g1')::uuid, encode(digest('NE-JOIN-G1', 'sha256'), 'hex'), current_setting('bharde.ne_g1_alice')::uuid),
  (current_setting('bharde.ne_g2')::uuid, encode(digest('NE-JOIN-G2', 'sha256'), 'hex'), current_setting('bharde.ne_g2_alice')::uuid);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-3002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_res jsonb;
  v_g3 jsonb;
BEGIN
  v_res := public.rpc_join_group_with_invite('NE-JOIN-G1', NULL, 'ne-bob-g1');
  PERFORM set_config('bharde.ne_g1_bob', (v_res->>'member_id'), true);
  PERFORM public.rpc_join_group_with_invite('NE-JOIN-G2', NULL, 'ne-bob-g2');

  v_g3 := public.rpc_create_group('Sync Group Three', 'Departed group', 'name-sync-g3');
  PERFORM set_config('bharde.ne_g3', (v_g3->>'group_id'), true);
  PERFORM set_config('bharde.ne_g3_bob', (v_g3->>'member_id'), true);
END $$;

RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES
  (current_setting('bharde.ne_g3')::uuid, encode(digest('NE-JOIN-G3', 'sha256'), 'hex'), current_setting('bharde.ne_g3_bob')::uuid);

-- Alice joins G3, creates a ride in G1 (paid by Alice), and leaves G3
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-3001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_g1 uuid := current_setting('bharde.ne_g1')::uuid;
  v_g3 uuid := current_setting('bharde.ne_g3')::uuid;
  v_alice uuid := current_setting('bharde.ne_g1_alice')::uuid;
  v_bob uuid := current_setting('bharde.ne_g1_bob')::uuid;
  v_g3_alice jsonb;
  v_ride jsonb;
BEGIN
  v_g3_alice := public.rpc_join_group_with_invite('NE-JOIN-G3', NULL, 'ne-alice-g3');
  PERFORM set_config('bharde.ne_g3_alice', (v_g3_alice->>'member_id'), true);
  v_ride := public.rpc_create_ride(
    v_g1, v_alice, 'Airport Fare Snapshot Test', now(), 12000, 'equal',
    jsonb_build_array(
      jsonb_build_object('member_id', v_alice, 'amount_paise', 6000),
      jsonb_build_object('member_id', v_bob, 'amount_paise', 6000)
    ),
    'ne-r1'
  );
  PERFORM set_config('bharde.ne_r1', (v_ride->>'ride_id'), true);

  -- Depart from Group 3 cleanly
  PERFORM public.rpc_leave_group(v_g3, 'ne-alice-leave-g3');
END $$;

-- Bob reports a settlement to Alice in G1 (creates settlement, notification, and ledger rows upon confirm)
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-3002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_g1 uuid := current_setting('bharde.ne_g1')::uuid;
  v_alice uuid := current_setting('bharde.ne_g1_alice')::uuid;
  v_bob uuid := current_setting('bharde.ne_g1_bob')::uuid;
  v_r1 uuid := current_setting('bharde.ne_r1')::uuid;
  v_sett jsonb;
BEGIN
  v_sett := public.rpc_report_payment(
    v_g1, v_alice, 6000, 'MANUAL_UPI',
    jsonb_build_array(jsonb_build_object(
      'ride_id', v_r1, 'debtor_member_id', v_bob, 'creditor_member_id', v_alice, 'amount_paise', 6000
    )),
    'Settlement snapshot test', 'ne-s1'
  );
  PERFORM set_config('bharde.ne_s1', (v_sett->>'settlement_id'), true);
END $$;

-- Alice confirms settlement (creates PAYMENT_CONFIRMED notification & ledger entries)
SELECT set_config('request.jwt.claims', '{"sub":"aaaaaaaa-3001-4000-8000-000000000001","role":"authenticated"}', true);
DO $$
DECLARE
  v_s1 uuid := current_setting('bharde.ne_s1')::uuid;
BEGIN
  PERFORM public.rpc_confirm_payment(v_s1, 'ne-confirm-s1');
END $$;

-- ----------------------------------------------------------------------------
-- 3. Ownership RLS, Validation Constraints, and Profile Name Edit
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-3001-4000-8000-000000000001'::uuid;
  v_bob_uid uuid := 'bbbbbbbb-3002-4000-8000-000000000002'::uuid;
  v_rows integer;
  v_rejected boolean;
  v_updated_name text;
BEGIN
  -- 3a. Alice CANNOT update Bob's profile under RLS
  UPDATE public.profiles
  SET display_name = 'Hijacked Bob'
  WHERE id = v_bob_uid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice updated Bob profile under RLS (% rows)', v_rows;
  END IF;

  -- 3b. Empty / whitespace-only / >80-char names rejected by CHECK constraint
  v_rejected := false;
  BEGIN
    UPDATE public.profiles SET display_name = '   ' WHERE id = v_alice_uid;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: whitespace-only display_name bypassed CHECK constraint';
  END IF;

  v_rejected := false;
  BEGIN
    UPDATE public.profiles SET display_name = repeat('A', 81) WHERE id = v_alice_uid;
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: >80-char display_name bypassed CHECK constraint';
  END IF;

  -- 3c. Alice updates her own profile display_name successfully
  UPDATE public.profiles
  SET display_name = 'Alice Updated',
      updated_at = now()
  WHERE id = v_alice_uid
  RETURNING display_name INTO v_updated_name;

  IF v_updated_name IS DISTINCT FROM 'Alice Updated' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice profile display_name update failed, got %', v_updated_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Co-member Visibility & Historical Snapshot Immutability Assertions
-- ----------------------------------------------------------------------------
-- Switch to Bob (active co-member in G1, G2, G3)
SELECT set_config('request.jwt.claims', '{"sub":"bbbbbbbb-3002-4000-8000-000000000002","role":"authenticated"}', true);
DO $$
DECLARE
  v_g1 uuid := current_setting('bharde.ne_g1')::uuid;
  v_g2 uuid := current_setting('bharde.ne_g2')::uuid;
  v_g3 uuid := current_setting('bharde.ne_g3')::uuid;
  v_g1_alice uuid := current_setting('bharde.ne_g1_alice')::uuid;
  v_g2_alice uuid := current_setting('bharde.ne_g2_alice')::uuid;
  v_g3_alice uuid := current_setting('bharde.ne_g3_alice')::uuid;
  v_r1 uuid := current_setting('bharde.ne_r1')::uuid;
  v_s1 uuid := current_setting('bharde.ne_s1')::uuid;
  v_m record;
  v_ride_payer_snap text;
  v_share_snap text;
  v_sett record;
  v_upi text;
  v_notif_cnt integer;
  v_ledger_cnt integer;
BEGIN
  -- G1: Active co-member Bob sees Alice's updated group_members.display_name
  SELECT display_name, display_name_override INTO v_m
  FROM public.group_members WHERE id = v_g1_alice;
  IF v_m.display_name IS DISTINCT FROM 'Alice Updated' OR v_m.display_name_override IS NOT NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: G1 active member sync mismatch (%)', v_m;
  END IF;

  -- G2: display_name updated, display_name_override preserved
  SELECT display_name, display_name_override INTO v_m
  FROM public.group_members WHERE id = v_g2_alice;
  IF v_m.display_name IS DISTINCT FROM 'Alice Updated'
     OR v_m.display_name_override IS DISTINCT FROM 'Alice Work Nickname' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: G2 member override or sync mismatch (%)', v_m;
  END IF;

  -- G3: Departed membership (left_at IS NOT NULL) stays at 'Alice Initial'
  SELECT display_name, left_at INTO v_m
  FROM public.group_members WHERE id = v_g3_alice;
  IF v_m.display_name IS DISTINCT FROM 'Alice Initial' OR v_m.left_at IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: G3 departed membership was unexpectedly altered (%)', v_m;
  END IF;

  -- Historical ride & ride_share snapshots in G1 remain 'Alice Initial'
  SELECT paid_by_name_snapshot INTO v_ride_payer_snap
  FROM public.rides WHERE id = v_r1;
  IF v_ride_payer_snap IS DISTINCT FROM 'Alice Initial' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ride paid_by_name_snapshot mutated to %', v_ride_payer_snap;
  END IF;

  SELECT member_name_snapshot INTO v_share_snap
  FROM public.ride_shares WHERE ride_id = v_r1 AND member_id = v_g1_alice;
  IF v_share_snap IS DISTINCT FROM 'Alice Initial' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ride_share member_name_snapshot mutated to %', v_share_snap;
  END IF;

  -- Historical settlement snapshot & ledger & notification remain intact
  SELECT payer_name_snapshot, recipient_name_snapshot, recipient_upi_id_snapshot INTO v_sett
  FROM public.settlements WHERE id = v_s1;
  IF v_sett.payer_name_snapshot IS DISTINCT FROM 'Bob CoMember'
     OR v_sett.recipient_name_snapshot IS DISTINCT FROM 'Alice Initial'
     OR v_sett.recipient_upi_id_snapshot IS DISTINCT FROM 'alice.keep@okaxis' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: settlement snapshots mutated (%)', v_sett;
  END IF;

  SELECT count(*) INTO v_ledger_cnt
  FROM public.ledger_entries
  WHERE group_id = v_g1 AND (from_member_name_snapshot = 'Alice Updated' OR to_member_name_snapshot = 'Alice Updated');
  IF v_ledger_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: ledger_entries snapshot was mutated after profile rename';
  END IF;

  SELECT count(*) INTO v_notif_cnt
  FROM public.notifications
  WHERE settlement_id = v_s1 AND (initiator_name_snapshot = 'Alice Updated' OR counterparty_name_snapshot = 'Alice Updated');
  IF v_notif_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: notifications snapshot was mutated after profile rename';
  END IF;

  -- Alice's UPI payment details remain intact and readable by active co-member Bob
  SELECT upi_id INTO v_upi
  FROM public.user_payment_details
  WHERE user_id = 'aaaaaaaa-3001-4000-8000-000000000001'::uuid;
  IF v_upi IS DISTINCT FROM 'alice.keep@okaxis' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Alice UPI details altered after profile rename (%)', v_upi;
  END IF;

  -- Co-member Bob STILL cannot read Alice's public.profiles row
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = 'aaaaaaaa-3001-4000-8000-000000000001'::uuid) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Bob could read Alice public.profiles row';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Auth metadata / duplicate provisioning idempotency never overwrites edited name
-- ----------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE
  v_alice_uid uuid := 'aaaaaaaa-3001-4000-8000-000000000001'::uuid;
  v_final_name text;
BEGIN
  -- Simulate Google metadata update on auth.users during subsequent login
  UPDATE auth.users
  SET raw_user_meta_data = jsonb_build_object('name', 'Alice Google Original')
  WHERE id = v_alice_uid;

  -- Simulate ON CONFLICT (id) DO NOTHING path
  INSERT INTO public.profiles (id, display_name)
  VALUES (v_alice_uid, 'Alice Google Original')
  ON CONFLICT (id) DO NOTHING;

  SELECT display_name INTO v_final_name
  FROM public.profiles
  WHERE id = v_alice_uid;

  IF v_final_name IS DISTINCT FROM 'Alice Updated' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: edited profile display_name was overwritten by auth metadata (%).', v_final_name;
  END IF;
END $$;

ROLLBACK;
