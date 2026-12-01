-- ============================================================================
-- BHARDE. Phase 5.4 — Wave 1B.4A.2: Local Google Signup Guard (Auth Hook)
-- ============================================================================
-- Implements the Before User Created Auth Hook to enforce BHARDE's identity
-- policy at the database/Auth boundary:
--   - Only Phone OTP ('phone') is permitted for new-account registration.
--   - Google ('google'), Email/Password ('email'), and unknown/missing providers
--     are rejected with HTTP 403 before any auth.users row is inserted.
--   - Authenticated linkIdentity() calls do not create a new user and do not
--     trigger this hook.
--
-- Security:
--   - Uses SECURITY INVOKER (no table access required; inspects event jsonb only).
--   - Pins search_path = pg_catalog, pg_temp.
--   - Grants EXECUTE strictly to supabase_auth_admin and revokes from PUBLIC,
--     anon, and authenticated.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.hook_before_user_created(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text;
BEGIN
  IF event IS NOT NULL AND pg_catalog.jsonb_typeof(event) = 'object' THEN
    v_provider := pg_catalog.btrim(event->'user'->'app_metadata'->>'provider');
  END IF;

  IF v_provider = 'phone' THEN
    RETURN '{}'::jsonb;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'error',
    pg_catalog.jsonb_build_object(
      'http_code', 403,
      'message', 'New account registration is only permitted via phone number. Link Google after signing in with your phone.'
    )
  );
END;
$$;

COMMENT ON FUNCTION public.hook_before_user_created(jsonb) IS
  'Before User Created Auth Hook: permits only phone OTP signups and rejects all other providers with HTTP 403.';

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
REVOKE ALL ON FUNCTION public.hook_before_user_created(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hook_before_user_created(jsonb) TO supabase_auth_admin;
