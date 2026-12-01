-- ============================================================================
-- BHARDE. Phase 5.4 — Wave 1A.1: Profile Provisioning Verification Suite
-- ============================================================================
-- Run via:
--   Get-Content supabase/tests/phase5_4_profile_provisioning_verification.sql -Raw | docker exec -i supabase_db_bharde-local psql -U postgres -d postgres -v ON_ERROR_STOP=1
--
-- Wrapped in BEGIN ... ROLLBACK so no test artifacts persist.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Catalog Assertion: Exactly one non-internal trigger on_auth_user_created on auth.users
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_cnt integer;
BEGIN
  SELECT count(*)
  INTO v_cnt
  FROM pg_trigger t
  JOIN pg_class c ON t.tgrelid = c.oid
  JOIN pg_namespace n ON c.relnamespace = n.oid
  WHERE n.nspname = 'auth'
    AND c.relname = 'users'
    AND t.tgname = 'on_auth_user_created'
    AND NOT t.tgisinternal;

  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected exactly 1 non-internal trigger on_auth_user_created on auth.users, got %', v_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Test: New Auth user receives exactly one profile with display_name metadata
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000001',
  'user1@example.com',
  jsonb_build_object('display_name', 'Arjun Sharma')
);

DO $$
DECLARE
  v_cnt integer;
  v_name text;
BEGIN
  SELECT count(*), min(display_name)
  INTO v_cnt, v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000001';

  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected exactly 1 profile for user1, got %', v_cnt;
  END IF;

  IF v_name <> 'Arjun Sharma' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected display_name = Arjun Sharma, got %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Test: Fallback to raw_user_meta_data->>'name' when display_name is missing
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000002',
  'user2@example.com',
  jsonb_build_object('name', 'Pooja Patel')
);

DO $$
DECLARE
  v_name text;
BEGIN
  SELECT display_name INTO v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000002';

  IF v_name <> 'Pooja Patel' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected name fallback Pooja Patel, got %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Test: Empty and whitespace-only metadata falls back to email local-part
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000003',
  'rohan.commute@example.com',
  jsonb_build_object('display_name', '   ', 'name', '   ')
);

DO $$
DECLARE
  v_name text;
BEGIN
  SELECT display_name INTO v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000003';

  IF v_name <> 'rohan.commute' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected email local-part fallback rohan.commute, got %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Test: Missing email and missing/empty metadata uses safe fallback ('Member')
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000004',
  NULL,
  NULL
);

DO $$
DECLARE
  v_name text;
BEGIN
  SELECT display_name INTO v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000004';

  IF v_name <> 'Member' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected final fallback Member, got %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Test: Overlong metadata produces a valid display name truncated to 80 chars
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000005',
  'user5@example.com',
  jsonb_build_object('display_name', repeat('Z', 120))
);

DO $$
DECLARE
  v_name text;
  v_len integer;
BEGIN
  SELECT display_name, char_length(display_name)
  INTO v_name, v_len
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000005';

  IF v_len <> 80 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected length 80, got %', v_len;
  END IF;

  IF v_name <> repeat('Z', 80) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Truncated value does not match expected 80 Zs';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. Test: ON CONFLICT (id) DO NOTHING protects an existing profile from duplicate insert
-- ----------------------------------------------------------------------------
-- Pre-create profile for user 6 with initial display name
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000006',
  'user6@example.com',
  jsonb_build_object('display_name', 'Original Name')
);

-- Update profile directly with a distinct customized display name
UPDATE public.profiles
SET display_name = 'Manually Updated Name'
WHERE id = '10000000-0000-4000-0000-000000000006';

-- Attempt duplicate insert to verify ON CONFLICT DO NOTHING does not overwrite it
DO $$
DECLARE
  v_fake_user record;
BEGIN
  SELECT * INTO v_fake_user FROM auth.users WHERE id = '10000000-0000-4000-0000-000000000006';
  INSERT INTO public.profiles (id, display_name)
  VALUES (v_fake_user.id, 'Should Be Ignored')
  ON CONFLICT (id) DO NOTHING;
END $$;

DO $$
DECLARE
  v_name text;
BEGIN
  SELECT display_name INTO v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000006';

  IF v_name <> 'Manually Updated Name' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Expected existing profile to be preserved, got %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 8. Test: Actual backfill recovery of missing profile and existing preservation
-- ----------------------------------------------------------------------------
-- 1. Create an Auth user and confirm its profile was automatically created
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES (
  '10000000-0000-4000-0000-000000000007',
  'user7.commute@example.com',
  jsonb_build_object('display_name', 'Recoverable User')
);

DO $$
DECLARE
  v_cnt integer;
  v_name text;
BEGIN
  SELECT count(*), min(display_name)
  INTO v_cnt, v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000007';

  IF v_cnt <> 1 OR v_name <> 'Recoverable User' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: User 7 profile was not automatically created';
  END IF;
END $$;

-- 2. Delete only that test profile using the privileged test context
DELETE FROM public.profiles WHERE id = '10000000-0000-4000-0000-000000000007';

DO $$
DECLARE
  v_cnt integer;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.profiles WHERE id = '10000000-0000-4000-0000-000000000007';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Failed to delete user 7 profile for backfill test';
  END IF;
END $$;

-- 3. Execute the exact backfill SQL from migration 008
INSERT INTO public.profiles (id, display_name)
SELECT
  u.id,
  COALESCE(
    NULLIF(btrim(substr(
      COALESCE(
        NULLIF(btrim(u.raw_user_meta_data->>'display_name'), ''),
        NULLIF(btrim(u.raw_user_meta_data->>'name'), ''),
        NULLIF(btrim(split_part(u.email, '@', 1)), '')
      ), 1, 80
    )), ''),
    'Member'
  ) AS display_name
FROM auth.users u
LEFT JOIN public.profiles p ON p.id = u.id
WHERE p.id IS NULL
ON CONFLICT (id) DO NOTHING;

-- 4 & 5. Verify exactly one profile is restored with expected display name
DO $$
DECLARE
  v_cnt integer;
  v_name text;
BEGIN
  SELECT count(*), min(display_name)
  INTO v_cnt, v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000007';

  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Backfill did not restore exactly 1 profile for user 7, got %', v_cnt;
  END IF;

  IF v_name <> 'Recoverable User' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Backfill restored unexpected name for user 7: %', v_name;
  END IF;
END $$;

-- 6. Verify existing profiles with manually updated names remain unchanged
DO $$
DECLARE
  v_name text;
BEGIN
  SELECT display_name INTO v_name
  FROM public.profiles
  WHERE id = '10000000-0000-4000-0000-000000000006';

  IF v_name <> 'Manually Updated Name' THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Backfill altered existing profile name: %', v_name;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 9. Test: Auth insertion atomic rollback when profile insertion fails (F-01)
-- ----------------------------------------------------------------------------
-- Attach a temporary BEFORE INSERT trigger on public.profiles to deliberately induce
-- a failure only for a specific test user ID
CREATE OR REPLACE FUNCTION pg_temp.fail_profile_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id = '10000000-0000-4000-0000-000000000099'::uuid THEN
    RAISE EXCEPTION 'INDUCED_PROFILE_INSERT_FAILURE' USING ERRCODE = 'P9999';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_test_fail_profile_insert
  BEFORE INSERT ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION pg_temp.fail_profile_insert();

DO $$
DECLARE
  v_failed boolean := false;
  v_cnt integer;
BEGIN
  BEGIN
    INSERT INTO auth.users (id, email, raw_user_meta_data)
    VALUES (
      '10000000-0000-4000-0000-000000000099',
      'fail@example.com',
      jsonb_build_object('display_name', 'Will Fail')
    );
  EXCEPTION WHEN SQLSTATE 'P9999' THEN
    IF SQLERRM LIKE '%INDUCED_PROFILE_INSERT_FAILURE%' THEN
      v_failed := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_failed THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Auth user insert unexpectedly succeeded or did not raise P9999';
  END IF;

  -- Verify neither auth.users row nor public.profiles row exists afterward
  SELECT count(*) INTO v_cnt FROM auth.users WHERE id = '10000000-0000-4000-0000-000000000099';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Auth user was not rolled back after profile failure';
  END IF;

  SELECT count(*) INTO v_cnt FROM public.profiles WHERE id = '10000000-0000-4000-0000-000000000099';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Profile exists for rolled back user';
  END IF;
END $$;

-- Clean up test trigger and function
DROP TRIGGER trg_test_fail_profile_insert ON public.profiles;
DROP FUNCTION pg_temp.fail_profile_insert();

-- ----------------------------------------------------------------------------
-- 10. Test: Direct execution of handle_new_user is revoked from unprivileged roles
-- ----------------------------------------------------------------------------
-- A. Catalog privilege assertion via has_function_privilege
DO $$
BEGIN
  IF has_function_privilege('authenticated', 'public.handle_new_user()', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: authenticated has EXECUTE privilege on public.handle_new_user()';
  END IF;
  IF has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: anon has EXECUTE privilege on public.handle_new_user()';
  END IF;
END $$;

-- B. Runtime permission denial assertion under authenticated role
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_denied boolean := false;
BEGIN
  BEGIN
    PERFORM public.handle_new_user();
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;

  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: handle_new_user should not be callable by authenticated role';
  END IF;
END $$;
RESET ROLE;

-- ----------------------------------------------------------------------------
-- 11. Test: Existing profile RLS policies remain intact
-- ----------------------------------------------------------------------------
-- Authenticated user can SELECT self, but NOT another user
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-0000-000000000001","role":"authenticated"}', true);

DO $$
DECLARE
  v_cnt integer;
BEGIN
  -- Alice can read own profile
  SELECT count(*) INTO v_cnt FROM public.profiles WHERE id = '10000000-0000-4000-0000-000000000001';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: User could not select own profile under RLS';
  END IF;

  -- Alice cannot read user2's profile
  SELECT count(*) INTO v_cnt FROM public.profiles WHERE id = '10000000-0000-4000-0000-000000000002';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: User read another user profile under RLS';
  END IF;
END $$;
RESET ROLE;

-- ----------------------------------------------------------------------------
-- 12. Test: Existing group creation & invite-join RPCs find provisioned profiles
-- ----------------------------------------------------------------------------
-- Provision Creator (Alice) and Joiner (Bob) purely via auth.users INSERT
INSERT INTO auth.users (id, email, raw_user_meta_data)
VALUES
  ('20000000-0000-4000-0000-000000000001', 'alice.prov@example.com', jsonb_build_object('display_name', 'Alice Provisioned')),
  ('20000000-0000-4000-0000-000000000002', 'bob.prov@example.com', jsonb_build_object('display_name', 'Bob Provisioned'));

-- Alice calls rpc_create_group as authenticated user
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"20000000-0000-4000-0000-000000000001","role":"authenticated"}', true);

DO $$
DECLARE
  v_res jsonb;
  v_grp_id uuid;
  v_mem_id uuid;
BEGIN
  v_res := public.rpc_create_group('Provisioned Test Group', 'Verification Group', 'prov-grp-key-1');
  v_grp_id := (v_res->>'group_id')::uuid;
  v_mem_id := (v_res->>'member_id')::uuid;

  IF v_grp_id IS NULL OR v_mem_id IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rpc_create_group failed for provisioned profile: %', v_res;
  END IF;

  PERFORM set_config('bharde.test_grp_id', v_grp_id::text, true);
  PERFORM set_config('bharde.test_alice_mem_id', v_mem_id::text, true);
END $$;

-- Alice generates an invite code (inserted directly into group_invites for test setup)
RESET ROLE;
INSERT INTO public.group_invites (group_id, invite_code_hash, created_by_member_id)
VALUES (
  current_setting('bharde.test_grp_id')::uuid,
  encode(digest('JOIN-PROV-1234', 'sha256'), 'hex'),
  current_setting('bharde.test_alice_mem_id')::uuid
);

-- Bob joins the group with invite code
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"20000000-0000-4000-0000-000000000002","role":"authenticated"}', true);

DO $$
DECLARE
  v_res jsonb;
  v_bob_mem_id uuid;
BEGIN
  v_res := public.rpc_join_group_with_invite('JOIN-PROV-1234', NULL, 'prov-bob-join-key-1');
  v_bob_mem_id := (v_res->>'member_id')::uuid;

  IF v_bob_mem_id IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: rpc_join_group_with_invite failed for provisioned profile: %', v_res;
  END IF;
END $$;

RESET ROLE;

-- All assertions passed cleanly!
ROLLBACK;
