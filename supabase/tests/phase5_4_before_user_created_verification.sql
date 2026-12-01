-- ============================================================================
-- BHARDE. Phase 5.4 — Wave 1B.4A.2: Before User Created Hook Verification
-- ============================================================================

DO $$
DECLARE
  v_prosecdef boolean;
  v_res jsonb;
BEGIN
  -- 1. Verify function exists and is SECURITY INVOKER (prosecdef = false)
  SELECT p.prosecdef
  INTO v_prosecdef
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'hook_before_user_created';

  IF v_prosecdef IS NULL THEN
    RAISE EXCEPTION 'FAIL: public.hook_before_user_created does not exist';
  END IF;

  IF v_prosecdef THEN
    RAISE EXCEPTION 'FAIL: public.hook_before_user_created must be SECURITY INVOKER';
  END IF;

  -- 2. Verify privilege grants: supabase_auth_admin YES; anon/authenticated/PUBLIC NO
  IF NOT has_function_privilege('supabase_auth_admin', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: supabase_auth_admin lacks EXECUTE on hook_before_user_created';
  END IF;

  IF has_function_privilege('anon', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: anon must NOT have EXECUTE on hook_before_user_created';
  END IF;

  IF has_function_privilege('authenticated', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: authenticated must NOT have EXECUTE on hook_before_user_created';
  END IF;

  -- 3. Phone provider is allowed ({})
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"phone","providers":["phone"]}}}'::jsonb);
  IF v_res <> '{}'::jsonb THEN
    RAISE EXCEPTION 'FAIL: phone provider should return {}, got %', v_res;
  END IF;

  -- 4. Google provider is rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"google","providers":["google"]}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: google provider should return 403, got %', v_res;
  END IF;

  -- 5. Email provider is rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"email","providers":["email"]}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: email provider should return 403, got %', v_res;
  END IF;

  -- 6. Unknown provider is rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"github"}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: unknown provider should return 403, got %', v_res;
  END IF;

  -- 7. Missing/null/empty payloads are rejected with 403
  v_res := public.hook_before_user_created('{}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: empty payload should return 403, got %', v_res;
  END IF;

  v_res := public.hook_before_user_created(NULL);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: NULL payload should return 403, got %', v_res;
  END IF;

  RAISE NOTICE 'PASS: All before_user_created hook SQL verification checks passed.';
END;
$$;
