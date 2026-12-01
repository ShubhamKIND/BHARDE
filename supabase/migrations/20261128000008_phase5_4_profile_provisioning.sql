-- ============================================================================
-- BHARDE. Phase 5.4 — Wave 1A.1: Automatic Profile Provisioning Trigger
-- ============================================================================
-- Creates a SECURITY DEFINER trigger on auth.users to automatically provision
-- a corresponding public.profiles row upon user signup.
--
-- Display name fallback hierarchy:
--   1. raw_user_meta_data->>'display_name'
--   2. raw_user_meta_data->>'name'
--   3. Email local-part (split_part(email, '@', 1))
--   4. 'Member'
--
-- Enforces:
--   - 1–80 character length constraint (trimmed and truncated if necessary)
--   - ON CONFLICT (id) DO NOTHING (idempotent, never overwrites existing profiles)
--   - Revocation of direct execution on trigger function from public/anon/authenticated
--   - Safe backfill of any existing auth.users without profiles
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Trigger Function: handle_new_user
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_raw_meta jsonb;
  v_candidate text;
  v_display_name text;
BEGIN
  v_raw_meta := NEW.raw_user_meta_data;

  -- 1. Extract candidate display name from metadata if valid object
  IF v_raw_meta IS NOT NULL AND jsonb_typeof(v_raw_meta) = 'object' THEN
    v_candidate := NULLIF(btrim(v_raw_meta->>'display_name'), '');
    IF v_candidate IS NULL THEN
      v_candidate := NULLIF(btrim(v_raw_meta->>'name'), '');
    END IF;
  END IF;

  -- 2. Fall back to email local-part if candidate is still missing
  IF v_candidate IS NULL AND NEW.email IS NOT NULL THEN
    v_candidate := NULLIF(btrim(split_part(NEW.email, '@', 1)), '');
  END IF;

  -- 3. Final safe fallback
  IF v_candidate IS NULL THEN
    v_candidate := 'Member';
  END IF;

  -- 4. Sanitize and enforce 1–80 length bound
  v_display_name := btrim(substr(v_candidate, 1, 80));
  IF char_length(v_display_name) = 0 THEN
    v_display_name := 'Member';
  END IF;

  -- 5. Insert profile record; do nothing if record already exists
  INSERT INTO public.profiles (id, display_name)
  VALUES (NEW.id, v_display_name)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.handle_new_user() IS
  'SECURITY DEFINER trigger function to automatically provision public.profiles on auth.users insert.';

-- Revoke direct execution privileges from unprivileged roles
REVOKE ALL ON FUNCTION public.handle_new_user() FROM public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Trigger on auth.users
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 3. Idempotent Backfill for Existing auth.users Lacking Profiles
-- ----------------------------------------------------------------------------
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
