-- ============================================================================
-- BHARDE. V1 — Profile Display Name Sync to Active Group Memberships
-- ============================================================================
-- Forward-only migration supporting user-initiated display name edits from Profile:
--   1. Adds a SECURITY DEFINER trigger function triggered AFTER UPDATE OF
--      display_name ON public.profiles.
--   2. Synchronizes active public.group_members.display_name across all groups
--      the user belongs to (left_at IS NULL), so co-members see the updated
--      name via group_members RLS without exposing private public.profiles.phone.
--   3. Preserves per-group display_name_override, departed memberships
--      (left_at IS NOT NULL), and ALL historical financial snapshots
--      (rides, ride_shares, settlements, refunds, ledger_entries, notifications).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.sync_profile_display_name_to_group_members()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_trimmed text;
BEGIN
  v_trimmed := btrim(NEW.display_name);

  IF v_trimmed IS NULL OR char_length(v_trimmed) = 0 THEN
    RETURN NEW;
  END IF;

  UPDATE public.group_members
  SET display_name = v_trimmed
  WHERE user_id = NEW.id
    AND left_at IS NULL
    AND display_name IS DISTINCT FROM v_trimmed;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.sync_profile_display_name_to_group_members() IS
  'SECURITY DEFINER trigger function syncing public.profiles.display_name changes to active public.group_members rows without altering overrides, departed history, or financial snapshots.';

REVOKE ALL ON FUNCTION public.sync_profile_display_name_to_group_members() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_profiles_sync_display_name_to_members ON public.profiles;
CREATE TRIGGER trg_profiles_sync_display_name_to_members
  AFTER UPDATE OF display_name ON public.profiles
  FOR EACH ROW
  WHEN (OLD.display_name IS DISTINCT FROM NEW.display_name)
  EXECUTE FUNCTION public.sync_profile_display_name_to_group_members();
