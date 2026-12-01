-- ============================================================================
-- BHARDE. Phase 5.3.3 — Notification Access & Verification Hardening
-- ============================================================================
-- Forward-only migration:
--   Allows authenticated users to SELECT and mark as read (is_read, read_at)
--   their own notifications (recipient_user_id = auth.uid()), including after
--   leaving or being removed from a group.
--   Does NOT weaken RLS on groups, group_members, rides, settlements, refunds,
--   ledger_entries, or any other group table.
-- ============================================================================

DROP POLICY IF EXISTS notifications_select_recipient ON public.notifications;
CREATE POLICY notifications_select_recipient
  ON public.notifications FOR SELECT
  TO authenticated
  USING (recipient_user_id = auth.uid());

DROP POLICY IF EXISTS notifications_update_read_recipient ON public.notifications;
CREATE POLICY notifications_update_read_recipient
  ON public.notifications FOR UPDATE
  TO authenticated
  USING (recipient_user_id = auth.uid())
  WITH CHECK (recipient_user_id = auth.uid());
