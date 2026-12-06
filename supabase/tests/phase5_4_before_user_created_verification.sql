-- ============================================================================
-- BHARDE. V1 — Before User Created Auth Hook Verification (Google-Only)
-- ============================================================================

DO $$
DECLARE
  v_prosecdef boolean;
  v_proconfig text[];
  v_res jsonb;
BEGIN
  -- 1. Verify function exists and is SECURITY INVOKER (prosecdef = false)
  SELECT p.prosecdef, p.proconfig
  INTO v_prosecdef, v_proconfig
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

  IF v_proconfig IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proconfig)) THEN
    RAISE EXCEPTION 'FAIL: public.hook_before_user_created search_path config unexpected: %', v_proconfig;
  END IF;

  -- 2. Verify privilege grants: supabase_auth_admin YES; PUBLIC/anon/authenticated NO
  IF NOT has_function_privilege('supabase_auth_admin', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: supabase_auth_admin lacks EXECUTE on hook_before_user_created';
  END IF;

  IF has_function_privilege('public', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: public must NOT have EXECUTE on hook_before_user_created';
  END IF;

  IF has_function_privilege('anon', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: anon must NOT have EXECUTE on hook_before_user_created';
  END IF;

  IF has_function_privilege('authenticated', 'public.hook_before_user_created(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: authenticated must NOT have EXECUTE on hook_before_user_created';
  END IF;

  -- 3. Google provider is allowed ({})
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"google","providers":["google"]}}}'::jsonb);
  IF v_res <> '{}'::jsonb THEN
    RAISE EXCEPTION 'FAIL: google provider should return {}, got %', v_res;
  END IF;

  -- Normalized Google provider (trimmed, mixed case) is also allowed ({})
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"  Google  "}}}'::jsonb);
  IF v_res <> '{}'::jsonb THEN
    RAISE EXCEPTION 'FAIL: normalized google provider should return {}, got %', v_res;
  END IF;

  -- 4. Phone provider is rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"phone","providers":["phone"]}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: phone provider should return 403, got %', v_res;
  END IF;

  -- 5. Email provider is rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"email","providers":["email"]}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: email provider should return 403, got %', v_res;
  END IF;

  -- 6. Unknown / unsupported providers are rejected with 403
  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"github"}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: github provider should return 403, got %', v_res;
  END IF;

  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"apple"}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: apple provider should return 403, got %', v_res;
  END IF;

  -- 7. Missing / blank / non-object / null payloads are rejected with 403
  v_res := public.hook_before_user_created('{}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: empty payload should return 403, got %', v_res;
  END IF;

  v_res := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"   "}}}'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: blank provider should return 403, got %', v_res;
  END IF;

  v_res := public.hook_before_user_created('[]'::jsonb);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: non-object payload should return 403, got %', v_res;
  END IF;

  v_res := public.hook_before_user_created(NULL);
  IF (v_res->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'FAIL: NULL payload should return 403, got %', v_res;
  END IF;

  RAISE NOTICE 'PASS: All Google-only before_user_created hook SQL verification checks passed.';
END;
$$;
