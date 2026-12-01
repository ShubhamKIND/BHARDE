-- ============================================================================
-- BHARDE. Phase 5.2 — Row Level Security, Helper Functions & Privilege Lock
-- ============================================================================
-- Scope: RLS enablement on all 12 tables, non-recursive membership helpers,
--        least-privilege client permissions, and financial write lockdown.
--        NO financial RPCs are created in this migration (Phase 5.3).
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 1. Non-recursive membership authorization helpers
-- ----------------------------------------------------------------------------
-- These functions use SECURITY DEFINER strictly to avoid RLS recursion when
-- group_members policies check active membership in the same table.
-- Both pin search_path and schema-qualify all object references.

CREATE OR REPLACE FUNCTION private.is_active_group_member(
  p_group_id uuid,
  p_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = p_user_id
      AND gm.left_at IS NULL
  );
$$;

CREATE OR REPLACE FUNCTION private.is_group_admin(
  p_group_id uuid,
  p_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = p_user_id
      AND gm.role = 'ADMIN'
      AND gm.left_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION private.is_active_group_member(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.is_group_admin(uuid, uuid) FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_active_group_member(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_group_admin(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Enable RLS on every application table
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ride_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settlement_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refund_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 3. Explicit privilege lockdown (deny all direct client writes on financial tables)
-- ----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;

-- profiles: owner-only SELECT, INSERT, UPDATE (never expose phone to other users)
GRANT SELECT, INSERT, UPDATE (display_name, phone, avatar_url, updated_at)
  ON public.profiles TO authenticated;

-- groups: active members can SELECT; admins can UPDATE name/description via RLS
GRANT SELECT, UPDATE (name, description, updated_at)
  ON public.groups TO authenticated;

-- group_members: active members can SELECT co-members; users can UPDATE own display_name_override
GRANT SELECT, UPDATE (display_name_override)
  ON public.group_members TO authenticated;

-- group_invites: admins can view metadata (never raw codes, only hashes); writes via Phase 5.3 RPC
GRANT SELECT ON public.group_invites TO authenticated;

-- Financial tables: READ-ONLY for authenticated clients (all writes go through Phase 5.3 RPCs)
GRANT SELECT ON public.rides TO authenticated;
GRANT SELECT ON public.ride_shares TO authenticated;
GRANT SELECT ON public.settlements TO authenticated;
GRANT SELECT ON public.settlement_allocations TO authenticated;
GRANT SELECT ON public.refunds TO authenticated;
GRANT SELECT ON public.refund_allocations TO authenticated;
GRANT SELECT ON public.ledger_entries TO authenticated;

-- notifications: recipient can SELECT and mark is_read / read_at only
GRANT SELECT, UPDATE (is_read, read_at) ON public.notifications TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. RLS Policies
-- ----------------------------------------------------------------------------

-- profiles (strictly self-only to protect phone privacy)
CREATE POLICY profiles_select_self
  ON public.profiles FOR SELECT
  TO authenticated
  USING (id = auth.uid());

CREATE POLICY profiles_insert_self
  ON public.profiles FOR INSERT
  TO authenticated
  WITH CHECK (id = auth.uid());

CREATE POLICY profiles_update_self
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

-- groups
CREATE POLICY groups_select_active_member
  ON public.groups FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(id, auth.uid()));

CREATE POLICY groups_update_admin
  ON public.groups FOR UPDATE
  TO authenticated
  USING (private.is_group_admin(id, auth.uid()))
  WITH CHECK (private.is_group_admin(id, auth.uid()));

-- group_members
CREATE POLICY group_members_select_same_group
  ON public.group_members FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

CREATE POLICY group_members_update_own_override
  ON public.group_members FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid() AND left_at IS NULL)
  WITH CHECK (user_id = auth.uid() AND left_at IS NULL);

-- group_invites (admins only; invite_code_hash is non-reversible)
CREATE POLICY group_invites_select_admin
  ON public.group_invites FOR SELECT
  TO authenticated
  USING (private.is_group_admin(group_id, auth.uid()));

-- rides
CREATE POLICY rides_select_active_member
  ON public.rides FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- ride_shares
CREATE POLICY ride_shares_select_active_member
  ON public.ride_shares FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- settlements
CREATE POLICY settlements_select_active_member
  ON public.settlements FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- settlement_allocations
CREATE POLICY settlement_allocations_select_active_member
  ON public.settlement_allocations FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- refunds
CREATE POLICY refunds_select_active_member
  ON public.refunds FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- refund_allocations
CREATE POLICY refund_allocations_select_active_member
  ON public.refund_allocations FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- ledger_entries
CREATE POLICY ledger_entries_select_active_member
  ON public.ledger_entries FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id, auth.uid()));

-- notifications (strictly recipient-only)
CREATE POLICY notifications_select_recipient
  ON public.notifications FOR SELECT
  TO authenticated
  USING (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id, auth.uid())
  );

CREATE POLICY notifications_update_read_recipient
  ON public.notifications FOR UPDATE
  TO authenticated
  USING (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id, auth.uid())
  )
  WITH CHECK (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id, auth.uid())
  );
