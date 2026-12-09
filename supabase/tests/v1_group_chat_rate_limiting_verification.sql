-- ============================================================================
-- BHARDE. V1 — SQL Verification Script for Group Chat Rate Limiting & Concurrency Safety
-- ============================================================================
-- Wrapped in BEGIN ... ROLLBACK so no test records persist.
-- Verifies:
--   1. Catalog check: covering index idx_group_messages_group_sender_created exists,
--      matches exact expected definition using pg_get_indexdef, and is valid (indisvalid) and ready (indisready).
--   2. Privilege check: private.derive_group_message_sender() has EXECUTE revoked
--      from PUBLIC (grantee OID 0), anon, and authenticated using aclexplode, acldefault('f'::"char", ...),
--      and non-NULL role OID verification.
--   3. Trigger attachment, security invoker property, and pinned search_path.
--   4. Rate limit enforcement: active user sending > 20 messages in 1 minute in
--      the same group triggers exception 'P0429' (RATE_LIMIT_EXCEEDED).
--   5. Idempotency bypass: resending an already committed client_nonce at or beyond
--      the rate limit triggers unique constraint violation '23505' (allowing client
--      recovery) rather than false positive 'P0429'.
--   6. Sender isolation: user B's rate limit quota is completely independent of user A.
--   7. Group isolation: user A's messages in Group 2 are completely independent of Group 1.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Catalog, Exact Index Definition & Privilege Verification
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_index_def text;
  v_expected_def text := 'CREATE INDEX idx_group_messages_group_sender_created ON public.group_messages USING btree (group_id, sender_user_id, created_at DESC)';
  v_prosecdef boolean;
  v_proconfig text[];
  v_trigger_ok boolean;
  v_anon_oid oid := to_regrole('anon');
  v_auth_oid oid := to_regrole('authenticated');
  v_public_exec_count integer;
BEGIN
  -- Explicitly verify that anon and authenticated roles exist (non-NULL OIDs)
  IF v_anon_oid IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: role ''anon'' does not exist in pg_roles';
  END IF;

  IF v_auth_oid IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: role ''authenticated'' does not exist in pg_roles';
  END IF;

  -- Verify covering index exists, matches exact definition, and is valid / ready
  SELECT pg_get_indexdef(c.oid)
  INTO v_index_def
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'idx_group_messages_group_sender_created'
    AND i.indisvalid
    AND i.indisready;

  IF v_index_def IS NULL THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: idx_group_messages_group_sender_created is missing, invalid, or not ready';
  END IF;

  IF btrim(regexp_replace(v_index_def, '\s+', ' ', 'g')) != btrim(regexp_replace(v_expected_def, '\s+', ' ', 'g')) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Index definition mismatch. Found: %, Expected: %', v_index_def, v_expected_def;
  END IF;

  -- Verify derive_group_message_sender is SECURITY INVOKER (prosecdef = false) and has pinned search_path
  SELECT p.prosecdef, p.proconfig
  INTO v_prosecdef, v_proconfig
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
    AND p.proname = 'derive_group_message_sender';

  IF v_prosecdef IS NULL OR v_prosecdef THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: derive_group_message_sender must be SECURITY INVOKER';
  END IF;

  IF v_proconfig IS NULL OR NOT ('search_path=pg_catalog, public, pg_temp' = ANY(v_proconfig)) THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: derive_group_message_sender must pin search_path=pg_catalog, public, pg_temp (found: %)', v_proconfig;
  END IF;

  -- Verify trigger attachment on public.group_messages
  SELECT EXISTS (
    SELECT 1
    FROM pg_trigger t
    WHERE t.tgrelid = 'public.group_messages'::regclass
      AND t.tgname = 'trg_group_messages_derive_sender'
      AND NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND t.tgfoid = 'private.derive_group_message_sender()'::regprocedure
  )
  INTO v_trigger_ok;

  IF NOT v_trigger_ok THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: trg_group_messages_derive_sender trigger missing or disabled on public.group_messages';
  END IF;

  -- Verify execute privilege revoked from PUBLIC (grantee OID 0), anon role OID, and authenticated role OID
  -- using acldefault with object type code 'f'::"char" (PostgreSQL 17 catalog compatibility).
  SELECT count(*)
  INTO v_public_exec_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace,
       LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, acldefault('f'::"char", p.proowner))) acl
  WHERE n.nspname = 'private'
    AND p.proname = 'derive_group_message_sender'
    AND acl.privilege_type = 'EXECUTE'
    AND (
      acl.grantee = 0                 -- PUBLIC (OID 0)
      OR acl.grantee = v_anon_oid      -- anon role OID
      OR acl.grantee = v_auth_oid      -- authenticated role OID
    );

  IF v_public_exec_count > 0 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: unprivileged roles (PUBLIC/anon/authenticated) must NOT have EXECUTE on private.derive_group_message_sender()';
  END IF;

  RAISE NOTICE 'CHECK 1 & 2 PASSED: Catalog, exact index definition, and privilege checks verified with robust OID and acldefault(''f'') checks.';
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Behavioral Verification: 20 msg/min limit, idempotency bypass, & isolation
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_user_a uuid := gen_random_uuid();
  v_user_b uuid := gen_random_uuid();
  v_group_1 uuid := gen_random_uuid();
  v_group_2 uuid := gen_random_uuid();
  v_member_a1 uuid := gen_random_uuid();
  v_member_b1 uuid := gen_random_uuid();
  v_member_a2 uuid := gen_random_uuid();
  v_nonce_first uuid := gen_random_uuid();
  i integer;
  v_rate_limit_tripped boolean := false;
  v_idempotent_retry_tripped_23505 boolean := false;
BEGIN
  -- Satisfy Supabase Auth foreign key constraint on auth.users for test profiles
  INSERT INTO auth.users (id, email)
  VALUES
    (v_user_a, 'user_a_' || v_user_a || '@example.com'),
    (v_user_b, 'user_b_' || v_user_b || '@example.com');

  -- Seed test profiles (upsert because auth.users insert auto-provisions public.profiles)
  INSERT INTO public.profiles (id, display_name)
  VALUES
    (v_user_a, 'Sender User A'),
    (v_user_b, 'Sender User B')
  ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name;

  -- Seed test groups
  INSERT INTO public.groups (id, name, created_by)
  VALUES
    (v_group_1, 'Test Group 1', v_user_a),
    (v_group_2, 'Test Group 2', v_user_a);

  -- Seed test memberships
  INSERT INTO public.group_members (id, group_id, user_id, display_name)
  VALUES
    (v_member_a1, v_group_1, v_user_a, 'Sender User A'),
    (v_member_b1, v_group_1, v_user_b, 'Sender User B'),
    (v_member_a2, v_group_2, v_user_a, 'Sender User A');

  -- Switch context to User A
  PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);
  PERFORM set_config('role', 'authenticated', true);

  -- Insert 20 messages rapidly into Group 1 (under the rate limit)
  FOR i IN 1..20 LOOP
    INSERT INTO public.group_messages (group_id, body, client_nonce)
    VALUES (
      v_group_1,
      'Message number ' || i,
      CASE WHEN i = 1 THEN v_nonce_first ELSE gen_random_uuid() END
    );
  END LOOP;

  RAISE NOTICE 'CHECK 3A PASSED: Successfully inserted 20 messages under rate limit.';

  -- Attempt 21st message in Group 1: MUST fail with P0429
  BEGIN
    INSERT INTO public.group_messages (group_id, body, client_nonce)
    VALUES (v_group_1, 'Message number 21 (overflow)', gen_random_uuid());
  EXCEPTION
    WHEN SQLSTATE 'P0429' THEN
      v_rate_limit_tripped := true;
  END;

  IF NOT v_rate_limit_tripped THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: 21st message within 1 minute did not trigger P0429 rate limit exception.';
  END IF;

  RAISE NOTICE 'CHECK 3B PASSED: 21st message correctly triggered P0429 rate limit.';

  -- Verify Idempotency Bypass: Retrying message 1 with its original nonce
  -- MUST bypass P0429 and trigger unique violation 23505 so chatService can recover it.
  BEGIN
    INSERT INTO public.group_messages (group_id, body, client_nonce)
    VALUES (v_group_1, 'Message number 1 retry', v_nonce_first);
  EXCEPTION
    WHEN SQLSTATE '23505' THEN
      v_idempotent_retry_tripped_23505 := true;
    WHEN SQLSTATE 'P0429' THEN
      RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Idempotent retry triggered P0429 instead of 23505 unique violation!';
  END;

  IF NOT v_idempotent_retry_tripped_23505 THEN
    RAISE EXCEPTION 'TEST_ASSERTION_FAILED: Idempotent retry did not trigger 23505 unique violation.';
  END IF;

  RAISE NOTICE 'CHECK 4 PASSED: Idempotent retry successfully bypassed rate limit and raised 23505.';

  -- Verify Group Isolation: User A should still be able to insert into Group 2
  INSERT INTO public.group_messages (group_id, body, client_nonce)
  VALUES (v_group_2, 'Message in group 2', gen_random_uuid());

  RAISE NOTICE 'CHECK 5 PASSED: Group isolation verified (Group 2 quota independent).';

  -- Switch context to User B: User B should still be able to insert into Group 1
  PERFORM set_config('request.jwt.claim.sub', v_user_b::text, true);

  INSERT INTO public.group_messages (group_id, body, client_nonce)
  VALUES (v_group_1, 'Message from user B in group 1', gen_random_uuid());

  RAISE NOTICE 'CHECK 6 PASSED: Sender isolation verified (User B quota independent).';
END;
$$;

ROLLBACK;
