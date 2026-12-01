-- ============================================================================
-- BHARDE. Phase 5.2 — Integrity & Security Remediation (Forward-Only)
-- ============================================================================
-- Scope: Remediates Phase 5.2 independent review findings without modifying
--        previously applied migrations:
--          - Fix 2: Enforce refund_allocations -> refunds(id, group_id, original_settlement_id)
--          - Fix 3: Enforce notifications -> group_members(id, group_id, user_id)
--          - Fix 4: Restrict private auth helpers to auth.uid() (1-arg signatures)
--          - Fix 5: Statement-level BEFORE TRUNCATE protection on ledger_entries
--          - Fix 7: Accurate COMMENT ON TABLE public.refund_allocations
--        NO Phase 5.3 RPCs are created in this migration.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Fix 2: Enforce refund allocation ownership to parent refund's settlement
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'uq_refunds_id_group_settlement'
      AND conrelid = 'public.refunds'::regclass
  ) THEN
    ALTER TABLE public.refunds
      ADD CONSTRAINT uq_refunds_id_group_settlement
      UNIQUE (id, group_id, original_settlement_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_refund_allocations_refund_settlement'
      AND conrelid = 'public.refund_allocations'::regclass
  ) THEN
    ALTER TABLE public.refund_allocations
      ADD CONSTRAINT fk_refund_allocations_refund_settlement
      FOREIGN KEY (refund_id, group_id, settlement_id)
      REFERENCES public.refunds(id, group_id, original_settlement_id)
      ON DELETE RESTRICT;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Fix 3: Enforce notification recipient_user_id matches recipient_member_id
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'uq_group_members_id_group_user'
      AND conrelid = 'public.group_members'::regclass
  ) THEN
    ALTER TABLE public.group_members
      ADD CONSTRAINT uq_group_members_id_group_user
      UNIQUE (id, group_id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_notifications_recipient_identity'
      AND conrelid = 'public.notifications'::regclass
  ) THEN
    ALTER TABLE public.notifications
      ADD CONSTRAINT fk_notifications_recipient_identity
      FOREIGN KEY (recipient_member_id, group_id, recipient_user_id)
      REFERENCES public.group_members(id, group_id, user_id)
      ON DELETE RESTRICT;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Fix 4: Restrict SECURITY DEFINER helpers to auth.uid() only
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_active_group_member(
  p_group_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = auth.uid()
      AND gm.left_at IS NULL
  );
$$;

CREATE OR REPLACE FUNCTION private.is_group_admin(
  p_group_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = auth.uid()
      AND gm.role = 'ADMIN'
      AND gm.left_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION private.is_active_group_member(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.is_group_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_active_group_member(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_group_admin(uuid) TO authenticated;

-- Update all RLS policies to use the 1-argument auth.uid()-bound helpers
DROP POLICY IF EXISTS groups_select_active_member ON public.groups;
CREATE POLICY groups_select_active_member
  ON public.groups FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(id));

DROP POLICY IF EXISTS groups_update_admin ON public.groups;
CREATE POLICY groups_update_admin
  ON public.groups FOR UPDATE
  TO authenticated
  USING (private.is_group_admin(id))
  WITH CHECK (private.is_group_admin(id));

DROP POLICY IF EXISTS group_members_select_same_group ON public.group_members;
CREATE POLICY group_members_select_same_group
  ON public.group_members FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS group_invites_select_admin ON public.group_invites;
CREATE POLICY group_invites_select_admin
  ON public.group_invites FOR SELECT
  TO authenticated
  USING (private.is_group_admin(group_id));

DROP POLICY IF EXISTS rides_select_active_member ON public.rides;
CREATE POLICY rides_select_active_member
  ON public.rides FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS ride_shares_select_active_member ON public.ride_shares;
CREATE POLICY ride_shares_select_active_member
  ON public.ride_shares FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS settlements_select_active_member ON public.settlements;
CREATE POLICY settlements_select_active_member
  ON public.settlements FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS settlement_allocations_select_active_member ON public.settlement_allocations;
CREATE POLICY settlement_allocations_select_active_member
  ON public.settlement_allocations FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS refunds_select_active_member ON public.refunds;
CREATE POLICY refunds_select_active_member
  ON public.refunds FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS refund_allocations_select_active_member ON public.refund_allocations;
CREATE POLICY refund_allocations_select_active_member
  ON public.refund_allocations FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS ledger_entries_select_active_member ON public.ledger_entries;
CREATE POLICY ledger_entries_select_active_member
  ON public.ledger_entries FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

DROP POLICY IF EXISTS notifications_select_recipient ON public.notifications;
CREATE POLICY notifications_select_recipient
  ON public.notifications FOR SELECT
  TO authenticated
  USING (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id)
  );

DROP POLICY IF EXISTS notifications_update_read_recipient ON public.notifications;
CREATE POLICY notifications_update_read_recipient
  ON public.notifications FOR UPDATE
  TO authenticated
  USING (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id)
  )
  WITH CHECK (
    recipient_user_id = auth.uid()
    AND private.is_active_group_member(group_id)
  );

-- Remove the old 2-argument helpers so callers cannot probe arbitrary user IDs
DROP FUNCTION IF EXISTS private.is_active_group_member(uuid, uuid);
DROP FUNCTION IF EXISTS private.is_group_admin(uuid, uuid);

-- ----------------------------------------------------------------------------
-- Fix 5: Protect ledger_entries against TRUNCATE (statement-level trigger)
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_ledger_entries_no_truncate ON public.ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_truncate
  BEFORE TRUNCATE ON public.ledger_entries
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_ledger_entry_mutation();

-- ----------------------------------------------------------------------------
-- Fix 7: Correct refund_allocations table documentation
-- ----------------------------------------------------------------------------
COMMENT ON TABLE public.refund_allocations IS
  'Explicit refund allocations tied to an existing settlement_allocations row for the parent refund''s original_settlement_id and the referenced ride.';
