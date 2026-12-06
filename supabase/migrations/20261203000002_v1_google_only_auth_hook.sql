-- ============================================================================
-- BHARDE. V1 — Google-Only Before User Created Auth Hook (Forward-Only)
-- ============================================================================
-- Supersedes the provider check from 20261202000001_v1_upi_payment_details_and_oauth.sql.
-- BHARDE supports Google OAuth authentication exclusively; phone OTP signup is
-- disabled and must be rejected at user creation time.
--
-- Preserves:
--   - SECURITY INVOKER (prosecdef = false, matching 20261128000009 & 20261202000001)
--   - SET search_path = pg_catalog, pg_temp
--   - EXECUTE granted solely to supabase_auth_admin (revoked from PUBLIC, anon, authenticated)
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
    v_provider := pg_catalog.lower(pg_catalog.btrim(event->'user'->'app_metadata'->>'provider'));
  END IF;

  IF v_provider = 'google' THEN
    RETURN '{}'::jsonb;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'error',
    pg_catalog.jsonb_build_object(
      'http_code', 403,
      'message', 'Only Google sign-in is allowed for BHARDE accounts.'
    )
  );
END;
$$;

COMMENT ON FUNCTION public.hook_before_user_created(jsonb) IS
  'Before User Created Auth Hook: permits Google OAuth signups exclusively and rejects phone, email, unknown, and missing providers with HTTP 403.';

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
REVOKE ALL ON FUNCTION public.hook_before_user_created(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hook_before_user_created(jsonb) TO supabase_auth_admin;
