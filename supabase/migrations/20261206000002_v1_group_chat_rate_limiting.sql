-- ============================================================================
-- BHARDE. V1 — Private Group Chat Rate Limiting & Concurrency Safety
-- (Prepared Forward-Only Migration — DO NOT EXECUTE DIRECTLY ON PRODUCTION)
-- ============================================================================
-- Scope:
--   1. Adds covering composite index on (group_id, sender_user_id, created_at DESC)
--      to optimize rolling-window rate-limiting queries.
--   2. Updates private.derive_group_message_sender() trigger function to enforce
--      a rolling 1-minute rate limit (default 20 messages/minute per sender per group).
--   3. Serializes concurrent inserts for the same group and sender using transaction-
--      scoped advisory lock: pg_advisory_xact_lock(hashtext('chat_rate:' || group_id || ':' || uid)),
--      preventing race conditions under multi-tab / automated bursts.
--   4. Bypasses the rate limit check when NEW.client_nonce is already present for
--      the (group_id, sender_user_id), allowing the insert to reach the unique
--      constraint (uq_group_messages_group_sender_nonce) and raise error code '23505'.
--      This preserves idempotent retry recovery in chatService.ts without 429 false positives.
--   5. Employs standard PostgreSQL custom error code 'P0429' (mapped to HTTP 429 /
--      rate_limit failure in client chatService).
--   6. Preserves existing V1 immutability, RLS, and security invoker guarantees.
--
-- Financial Isolation Guarantee:
--   Does NOT modify rides, ride_shares, settlements, settlement_allocations,
--   refunds, refund_allocations, ledger_entries, notifications, or any RPCs.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Covering index for rolling rate-limit queries
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_group_messages_group_sender_created
  ON public.group_messages (group_id, sender_user_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 2. Enhanced authoritative trigger with rate limiting & idempotency bypass
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.derive_group_message_sender()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_member record;
  v_recent_count bigint;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED: Authenticated user required to send group messages.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.group_id IS NULL THEN
    RAISE EXCEPTION 'GROUP_ID_REQUIRED'
      USING ERRCODE = '23502';
  END IF;

  -- Runs under caller privileges (SECURITY INVOKER); public.group_members
  -- SELECT RLS delegates to private.is_active_group_member(group_id).
  SELECT
    gm.id,
    gm.display_name,
    gm.display_name_override
  INTO v_member
  FROM public.group_members gm
  WHERE gm.group_id = NEW.group_id
    AND gm.user_id = v_uid
    AND gm.left_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_ACTIVE_GROUP_MEMBER: Only active group members can send messages.'
      USING ERRCODE = '42501';
  END IF;

  -- Authoritatively stamp identity, snapshot, and server timestamp.
  NEW.sender_user_id := v_uid;
  NEW.sender_member_id := v_member.id;
  NEW.sender_name_snapshot := COALESCE(
    NULLIF(pg_catalog.btrim(v_member.display_name_override), ''),
    pg_catalog.btrim(v_member.display_name)
  );
  NEW.created_at := pg_catalog.now();

  IF NEW.body IS NOT NULL THEN
    NEW.body := pg_catalog.btrim(NEW.body, E' \t\r\n');
  END IF;

  -- --------------------------------------------------------------------------
  -- Concurrency-Safe Rate Limiting (20 messages / 60 seconds per group & sender)
  -- --------------------------------------------------------------------------
  -- 1. Serialize concurrent requests for this (group_id, sender_user_id) pair
  --    within the transaction. The lock automatically releases on COMMIT or ROLLBACK.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(
      pg_catalog.concat('chat_rate:', NEW.group_id::text, ':', v_uid::text)
    )
  );

  -- 2. Idempotency bypass: If this exact client_nonce has already been recorded
  --    for this sender in this group, do NOT trip the rate limit. Instead, allow
  --    the insert to proceed to the unique index uq_group_messages_group_sender_nonce,
  --    which raises 23505 (unique_violation). The client chatService catches 23505
  --    and seamlessly recovers the existing message without a false 429 error.
  IF NEW.client_nonce IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.group_messages gm
      WHERE gm.group_id = NEW.group_id
        AND gm.sender_user_id = v_uid
        AND gm.client_nonce = NEW.client_nonce
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- 3. Count messages created by this sender in this group in the last 60 seconds.
  SELECT pg_catalog.count(*)
  INTO v_recent_count
  FROM public.group_messages gm
  WHERE gm.group_id = NEW.group_id
    AND gm.sender_user_id = v_uid
    AND gm.created_at >= (pg_catalog.now() - interval '1 minute');

  IF v_recent_count >= 20 THEN
    RAISE EXCEPTION 'RATE_LIMIT_EXCEEDED: You may send at most 20 messages per minute in this group.'
      USING ERRCODE = 'P0429';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.derive_group_message_sender()
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION private.derive_group_message_sender() IS
  'SECURITY INVOKER BEFORE INSERT trigger for public.group_messages. Enforces active sender derivation, advisory-locked 20 msg/min rate limiting with idempotency bypass, and trimming.';
