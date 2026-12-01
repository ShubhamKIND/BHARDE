-- ============================================================================
-- BHARDE. Phase 5.3.1 — Schema Corrections, Idempotency Claims & Lock Helpers
-- ============================================================================
-- Forward-only migration implementing Phase 5.3.1 architectural corrections:
--   1. Notification-party integrity:
--      - Renames ambiguous payer_member_id/recipient_member_id to
--        initiator_member_id/counterparty_member_id.
--      - Adds notification_recipient_member_id distinct from source parties.
--      - Enforces composite FKs to settlements and refunds.
--      - Enforces chk_notifications_recipient_role and partial unique indexes.
--   2. User-scoped idempotency claims table (private.idempotency_claims)
--      with payload hash verification and result/status consistency check.
--   3. Internal private helpers for canonical locking (hashtextextended),
--      idempotency claim/complete, auth.uid() resolution, and admin assertion.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Notification-party integrity remediation (Section 4)
-- ----------------------------------------------------------------------------
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS fk_notifications_recipient_identity,
  DROP CONSTRAINT IF EXISTS fk_notifications_payer_member,
  DROP CONSTRAINT IF EXISTS fk_notifications_recipient_member;

ALTER TABLE public.notifications
  RENAME COLUMN payer_member_id TO initiator_member_id;

ALTER TABLE public.notifications
  RENAME COLUMN payer_name_snapshot TO initiator_name_snapshot;

ALTER TABLE public.notifications
  RENAME COLUMN recipient_member_id TO counterparty_member_id;

ALTER TABLE public.notifications
  RENAME COLUMN recipient_name_snapshot TO counterparty_name_snapshot;

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS notification_recipient_member_id uuid;

-- Backfill if any rows exist prior to Phase 5.3.1
UPDATE public.notifications
SET notification_recipient_member_id = CASE
  WHEN notification_type IN ('PAYMENT_CONFIRMATION_REQUESTED', 'REFUND_CONFIRMATION_REQUESTED')
    THEN counterparty_member_id
  ELSE initiator_member_id
END
WHERE notification_recipient_member_id IS NULL;

ALTER TABLE public.notifications
  ALTER COLUMN notification_recipient_member_id SET NOT NULL;

ALTER TABLE public.notifications
  ADD CONSTRAINT fk_notifications_initiator_member
    FOREIGN KEY (initiator_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_notifications_counterparty_member
    FOREIGN KEY (counterparty_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_notifications_settlement_parties
    FOREIGN KEY (settlement_id, group_id, initiator_member_id, counterparty_member_id)
    REFERENCES public.settlements(id, group_id, payer_member_id, recipient_member_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT fk_notifications_refund_parties
    FOREIGN KEY (refund_id, group_id, initiator_member_id, counterparty_member_id)
    REFERENCES public.refunds(id, group_id, refunding_member_id, receiving_member_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT fk_notifications_recipient_identity
    FOREIGN KEY (notification_recipient_member_id, group_id, recipient_user_id)
    REFERENCES public.group_members(id, group_id, user_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT chk_notifications_distinct_source_parties
    CHECK (initiator_member_id <> counterparty_member_id),
  ADD CONSTRAINT chk_notifications_recipient_role
    CHECK (
      (
        notification_type IN ('PAYMENT_CONFIRMATION_REQUESTED', 'REFUND_CONFIRMATION_REQUESTED')
        AND notification_recipient_member_id = counterparty_member_id
      ) OR (
        notification_type IN ('PAYMENT_CONFIRMED', 'PAYMENT_REJECTED', 'REFUND_CONFIRMED', 'REFUND_REJECTED')
        AND notification_recipient_member_id = initiator_member_id
      )
    );

CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_settlement_type
  ON public.notifications (settlement_id, notification_type)
  WHERE settlement_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_refund_type
  ON public.notifications (refund_id, notification_type)
  WHERE refund_id IS NOT NULL;

COMMENT ON TABLE public.notifications IS
  'Informational in-app notifications for payments and refunds. Enforces source-party composite FKs and distinct notification_recipient_member_id binding.';

-- ----------------------------------------------------------------------------
-- 2. User-scoped idempotency claims (Sections 5.1 & 6)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private.idempotency_claims (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  operation_name text NOT NULL CHECK (char_length(btrim(operation_name)) >= 1),
  key            text NOT NULL CHECK (char_length(btrim(key)) >= 1),
  request_hash   text NOT NULL CHECK (char_length(request_hash) = 64),
  status         text NOT NULL DEFAULT 'IN_PROGRESS'
                 CHECK (status IN ('IN_PROGRESS', 'COMMITTED')),
  result_ref     uuid,
  result_status  text,
  result_payload jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  committed_at   timestamptz,
  CONSTRAINT uq_idempotency_claims_scope UNIQUE (user_id, operation_name, key),
  CONSTRAINT chk_idempotency_committed_consistency CHECK (
    (status = 'IN_PROGRESS'
      AND result_ref IS NULL
      AND result_status IS NULL
      AND result_payload IS NULL
      AND committed_at IS NULL) OR
    (status = 'COMMITTED'
      AND result_ref IS NOT NULL
      AND result_status IS NOT NULL
      AND result_payload IS NOT NULL
      AND committed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_idempotency_claims_committed_at
  ON private.idempotency_claims (committed_at)
  WHERE status = 'COMMITTED';

REVOKE ALL ON TABLE private.idempotency_claims FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Internal RPC helper functions (never exposed to clients)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.require_auth_uid()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED' USING ERRCODE = 'P0401';
  END IF;
  RETURN v_uid;
END;
$$;

CREATE OR REPLACE FUNCTION private.resolve_member_display_name(
  p_display_name text,
  p_display_name_override text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(NULLIF(btrim(p_display_name_override), ''), btrim(p_display_name));
$$;

CREATE OR REPLACE FUNCTION private.assert_group_admin(
  p_group_id uuid,
  p_caller_member_id uuid
)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  SELECT gm.role
  INTO   v_role
  FROM   public.group_members gm
  WHERE  gm.id       = p_caller_member_id
    AND  gm.group_id = p_group_id
    AND  gm.left_at  IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  IF v_role <> 'ADMIN' THEN
    RAISE EXCEPTION 'NOT_GROUP_ADMIN' USING ERRCODE = 'P0403';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.acquire_group_lock(
  p_group_id uuid
)
RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(p_group_id::text, 0));
$$;

CREATE OR REPLACE FUNCTION private.acquire_group_locks(
  p_group_ids uuid[]
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_gid uuid;
BEGIN
  FOR v_gid IN
    SELECT DISTINCT g
    FROM unnest(p_group_ids) AS g
    WHERE g IS NOT NULL
    ORDER BY g ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_gid::text, 0));
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION private.claim_idempotency(
  p_user_id uuid,
  p_operation_name text,
  p_key text,
  p_request_hash text
)
RETURNS TABLE (
  claim_id uuid,
  already_committed boolean,
  result_payload jsonb
)
LANGUAGE plpgsql
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_id uuid;
  v_hash text;
  v_status text;
  v_payload jsonb;
BEGIN
  IF p_key IS NULL OR char_length(btrim(p_key)) = 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  INSERT INTO private.idempotency_claims (
    user_id, operation_name, key, request_hash, status
  ) VALUES (
    p_user_id, p_operation_name, p_key, p_request_hash, 'IN_PROGRESS'
  )
  ON CONFLICT (user_id, operation_name, key) DO NOTHING;

  SELECT ic.id, ic.request_hash, ic.status, ic.result_payload
  INTO   v_id, v_hash, v_status, v_payload
  FROM   private.idempotency_claims ic
  WHERE  ic.user_id = p_user_id
    AND  ic.operation_name = p_operation_name
    AND  ic.key = p_key
  FOR UPDATE;

  IF v_hash <> p_request_hash THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REUSED' USING ERRCODE = 'P0409';
  END IF;

  IF v_status = 'COMMITTED' THEN
    RETURN QUERY SELECT v_id, true, v_payload;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_id, false, NULL::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION private.complete_idempotency(
  p_claim_id uuid,
  p_result_ref uuid,
  p_result_status text,
  p_result_payload jsonb
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, private, pg_temp
AS $$
BEGIN
  UPDATE private.idempotency_claims
  SET status         = 'COMMITTED',
      result_ref     = p_result_ref,
      result_status  = p_result_status,
      result_payload = p_result_payload,
      committed_at   = now()
  WHERE id = p_claim_id
    AND status = 'IN_PROGRESS';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CLAIM_INVALID_STATE' USING ERRCODE = 'P0500';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.require_auth_uid() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.resolve_member_display_name(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.assert_group_admin(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.acquire_group_lock(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.acquire_group_locks(uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.claim_idempotency(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.complete_idempotency(uuid, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
