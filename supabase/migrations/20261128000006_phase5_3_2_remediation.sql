-- ============================================================================
-- BHARDE. Phase 5.3.2 — Targeted Remediation (Forward-Only)
-- ============================================================================
-- Scope:
--   1. F-01: Automatic rejection of PENDING settlements & refunds when a
--      member leaves (rpc_leave_group) or is removed (rpc_remove_group_member),
--      releasing RESERVED allocations, preserving CONFIRMED allocations,
--      emitting notifications, and enforcing canonical lock ordering.
--   2. F-03: Explicit boolean sentinel (v_payer_found) for payer lookup in
--      rpc_create_ride so PAYER_NOT_IN_GROUP (P0404) is reliably raised.
--   3. F-04: Explicit NULL validation before NOT IN checks in:
--      - rpc_create_ride (p_split_type -> INVALID_SPLIT_TYPE)
--      - rpc_report_payment (p_payment_method -> INVALID_PAYMENT_METHOD)
--      - rpc_change_member_role (p_new_role -> INVALID_ARGUMENTS)
--   4. F-07: Explicit IF NOT FOUND check after original settlement lock in
--      rpc_confirm_refund (ORIGINAL_SETTLEMENT_NOT_FOUND, P0404).
--   5. Security: Inspected all RLS policies; USAGE ON SCHEMA private for
--      authenticated is required by private.is_active_group_member(uuid) and
--      private.is_group_admin(uuid) and is intentionally preserved.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Private helper: F-01 departure cleanup for PENDING settlements & refunds
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.cleanup_pending_requests_for_departing_member(
  p_group_id uuid,
  p_departing_member_id uuid,
  p_claim_id uuid,
  p_reason_note text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_settlement_ids uuid[];
  v_refund_ids uuid[];
  v_settlement record;
  v_refund record;
  v_initiator_user_id uuid;
BEGIN
  -- A. Identify every PENDING settlement where departing member is either party
  SELECT ARRAY(
    SELECT s.id
    FROM   public.settlements s
    WHERE  s.group_id = p_group_id
      AND  s.status = 'PENDING'
      AND  (s.payer_member_id = p_departing_member_id OR s.recipient_member_id = p_departing_member_id)
    ORDER BY s.id::text ASC
  ) INTO v_settlement_ids;

  -- B. Identify every PENDING refund where departing member is either party
  SELECT ARRAY(
    SELECT rf.id
    FROM   public.refunds rf
    WHERE  rf.group_id = p_group_id
      AND  rf.status = 'PENDING'
      AND  (rf.refunding_member_id = p_departing_member_id OR rf.receiving_member_id = p_departing_member_id)
    ORDER BY rf.id::text ASC
  ) INTO v_refund_ids;

  -- C. Acquire row locks in exact canonical order:
  --    1) Affected settlements (ordered by UUID)
  --    2) Affected refunds (ordered by UUID)
  --    3) RESERVED settlement allocations (ordered by UUID)
  --    4) RESERVED refund allocations (ordered by UUID)
  IF array_length(v_settlement_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.settlements s
    WHERE  s.id = ANY(v_settlement_ids)
      AND  s.group_id = p_group_id
    ORDER BY s.id::text ASC
    FOR UPDATE;
  END IF;

  IF array_length(v_refund_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.refunds rf
    WHERE  rf.id = ANY(v_refund_ids)
      AND  rf.group_id = p_group_id
    ORDER BY rf.id::text ASC
    FOR UPDATE;
  END IF;

  IF array_length(v_settlement_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = ANY(v_settlement_ids)
      AND  sa.group_id = p_group_id
      AND  sa.allocation_state = 'RESERVED'
    ORDER BY sa.id::text ASC
    FOR UPDATE;
  END IF;

  IF array_length(v_refund_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.refund_allocations ra
    WHERE  ra.refund_id = ANY(v_refund_ids)
      AND  ra.group_id = p_group_id
      AND  ra.allocation_state = 'RESERVED'
    ORDER BY ra.id::text ASC
    FOR UPDATE;
  END IF;

  -- D & E. Revalidate and reject each affected PENDING settlement
  IF array_length(v_settlement_ids, 1) IS NOT NULL THEN
    FOR v_settlement IN
      SELECT s.*
      FROM   public.settlements s
      WHERE  s.id = ANY(v_settlement_ids)
        AND  s.group_id = p_group_id
        AND  s.status = 'PENDING'
      ORDER BY s.id::text ASC
    LOOP
      UPDATE public.settlements
      SET status = 'REJECTED',
          resolved_at = now(),
          confirmation_idempotency_key = 'void:' || p_claim_id::text || ':' || v_settlement.id::text
      WHERE id = v_settlement.id;

      UPDATE public.settlement_allocations
      SET allocation_state = 'RELEASED',
          updated_at = now()
      WHERE settlement_id = v_settlement.id
        AND allocation_state = 'RESERVED';

      SELECT gm.user_id
      INTO   v_initiator_user_id
      FROM   public.group_members gm
      WHERE  gm.id = v_settlement.payer_member_id;

      INSERT INTO public.notifications (
        group_id, recipient_user_id, notification_type, settlement_id,
        initiator_member_id, initiator_name_snapshot,
        counterparty_member_id, counterparty_name_snapshot,
        notification_recipient_member_id,
        amount_paise, payment_method, note, status, resolved_at
      ) VALUES (
        p_group_id,
        v_initiator_user_id,
        'PAYMENT_REJECTED',
        v_settlement.id,
        v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
        v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
        v_settlement.payer_member_id,
        v_settlement.amount_paise,
        v_settlement.payment_method,
        p_reason_note,
        'REJECTED',
        now()
      )
      ON CONFLICT (settlement_id, notification_type) WHERE settlement_id IS NOT NULL
      DO NOTHING;
    END LOOP;
  END IF;

  -- D & F. Revalidate and reject each affected PENDING refund
  IF array_length(v_refund_ids, 1) IS NOT NULL THEN
    FOR v_refund IN
      SELECT rf.*
      FROM   public.refunds rf
      WHERE  rf.id = ANY(v_refund_ids)
        AND  rf.group_id = p_group_id
        AND  rf.status = 'PENDING'
      ORDER BY rf.id::text ASC
    LOOP
      UPDATE public.refunds
      SET status = 'REJECTED',
          resolved_at = now(),
          confirmation_idempotency_key = 'void:' || p_claim_id::text || ':' || v_refund.id::text
      WHERE id = v_refund.id;

      UPDATE public.refund_allocations
      SET allocation_state = 'RELEASED',
          updated_at = now()
      WHERE refund_id = v_refund.id
        AND allocation_state = 'RESERVED';

      SELECT gm.user_id
      INTO   v_initiator_user_id
      FROM   public.group_members gm
      WHERE  gm.id = v_refund.refunding_member_id;

      INSERT INTO public.notifications (
        group_id, recipient_user_id, notification_type, refund_id,
        initiator_member_id, initiator_name_snapshot,
        counterparty_member_id, counterparty_name_snapshot,
        notification_recipient_member_id,
        amount_paise, note, status, resolved_at
      ) VALUES (
        p_group_id,
        v_initiator_user_id,
        'REFUND_REJECTED',
        v_refund.id,
        v_refund.refunding_member_id, v_refund.refunding_name_snapshot,
        v_refund.receiving_member_id, v_refund.receiving_name_snapshot,
        v_refund.refunding_member_id,
        v_refund.amount_paise,
        p_reason_note,
        'REJECTED',
        now()
      )
      ON CONFLICT (refund_id, notification_type) WHERE refund_id IS NOT NULL
      DO NOTHING;
    END LOOP;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.cleanup_pending_requests_for_departing_member(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. rpc_leave_group (F-01)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_leave_group(
  p_group_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_caller record;
  v_other_active_count integer;
  v_other_admin_count integer;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'GROUP_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  v_canonical := jsonb_build_object(
    'operation', 'rpc_leave_group',
    'group_id', p_group_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_leave_group', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  PERFORM private.acquire_group_lock(p_group_id);

  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  IF v_caller.role = 'ADMIN' THEN
    SELECT
      count(*) FILTER (WHERE gm.id <> v_caller.id),
      count(*) FILTER (WHERE gm.id <> v_caller.id AND gm.role = 'ADMIN')
    INTO v_other_active_count, v_other_admin_count
    FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.left_at IS NULL;

    IF v_other_active_count > 0 AND v_other_admin_count = 0 THEN
      RAISE EXCEPTION 'LAST_ADMIN_CANNOT_LEAVE' USING ERRCODE = 'P0409';
    END IF;
  END IF;

  PERFORM private.cleanup_pending_requests_for_departing_member(
    p_group_id,
    v_caller.id,
    v_claim_id,
    'Automatically rejected because a party left the group.'
  );

  UPDATE public.group_members
  SET left_at = now()
  WHERE id = v_caller.id;

  v_result := jsonb_build_object(
    'group_id', p_group_id,
    'member_id', v_caller.id,
    'status', 'LEFT'
  );

  PERFORM private.complete_idempotency(v_claim_id, v_caller.id, 'LEFT', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. rpc_remove_group_member (F-01)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_remove_group_member(
  p_group_id uuid,
  p_target_member_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_caller record;
  v_target record;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_group_id IS NULL OR p_target_member_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS' USING ERRCODE = 'P0400';
  END IF;

  v_canonical := jsonb_build_object(
    'operation', 'rpc_remove_group_member',
    'group_id', p_group_id,
    'target_member_id', p_target_member_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_remove_group_member', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  PERFORM private.acquire_group_lock(p_group_id);

  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  PERFORM private.assert_group_admin(p_group_id, v_caller.id);

  IF p_target_member_id = v_caller.id THEN
    RAISE EXCEPTION 'CANNOT_REMOVE_SELF' USING ERRCODE = 'P0400';
  END IF;

  SELECT gm.*
  INTO   v_target
  FROM   public.group_members gm
  WHERE  gm.id = p_target_member_id
    AND  gm.group_id = p_group_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TARGET_MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0404';
  END IF;

  PERFORM private.cleanup_pending_requests_for_departing_member(
    p_group_id,
    v_target.id,
    v_claim_id,
    'Automatically rejected because a party was removed from the group.'
  );

  UPDATE public.group_members
  SET left_at = now()
  WHERE id = v_target.id;

  v_result := jsonb_build_object(
    'group_id', p_group_id,
    'member_id', v_target.id,
    'status', 'REMOVED'
  );

  PERFORM private.complete_idempotency(v_claim_id, v_target.id, 'REMOVED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. rpc_change_member_role (F-04: explicit NULL validation for p_new_role)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_change_member_role(
  p_group_id uuid,
  p_target_member_id uuid,
  p_new_role text,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_caller record;
  v_target record;
  v_other_admin_count integer;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_group_id IS NULL OR p_target_member_id IS NULL
     OR p_new_role IS NULL OR p_new_role NOT IN ('ADMIN', 'MEMBER') THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS' USING ERRCODE = 'P0400';
  END IF;

  v_canonical := jsonb_build_object(
    'operation', 'rpc_change_member_role',
    'group_id', p_group_id,
    'target_member_id', p_target_member_id,
    'new_role', p_new_role
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_change_member_role', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  PERFORM private.acquire_group_lock(p_group_id);

  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  PERFORM private.assert_group_admin(p_group_id, v_caller.id);

  SELECT gm.*
  INTO   v_target
  FROM   public.group_members gm
  WHERE  gm.id = p_target_member_id
    AND  gm.group_id = p_group_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TARGET_MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0404';
  END IF;

  IF v_target.role = 'ADMIN' AND p_new_role = 'MEMBER' THEN
    SELECT count(*)
    INTO   v_other_admin_count
    FROM   public.group_members gm
    WHERE  gm.group_id = p_group_id
      AND  gm.id <> v_target.id
      AND  gm.role = 'ADMIN'
      AND  gm.left_at IS NULL;

    IF v_other_admin_count = 0 THEN
      RAISE EXCEPTION 'CANNOT_DEMOTE_LAST_ADMIN' USING ERRCODE = 'P0409';
    END IF;
  END IF;

  UPDATE public.group_members
  SET role = p_new_role
  WHERE id = v_target.id;

  v_result := jsonb_build_object(
    'group_id', p_group_id,
    'member_id', v_target.id,
    'role', p_new_role,
    'status', 'ROLE_UPDATED'
  );

  PERFORM private.complete_idempotency(v_claim_id, v_target.id, 'ROLE_UPDATED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. rpc_create_ride (F-03: v_payer_found sentinel; F-04: NULL p_split_type)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_create_ride(
  p_group_id uuid,
  p_paid_by_member_id uuid,
  p_description text,
  p_ride_at timestamptz,
  p_total_paise bigint,
  p_split_type text,
  p_shares jsonb,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_clean_desc text;
  v_sorted_shares jsonb;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_caller record;
  v_payer record;
  v_payer_found boolean := false;
  v_payer_name text;
  v_share_sum bigint := 0;
  v_share_count integer := 0;
  v_distinct_count integer := 0;
  v_ride_id uuid;
  v_share record;
  v_member record;
  v_member_name text;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();
  v_clean_desc := btrim(p_description);

  IF p_group_id IS NULL OR p_paid_by_member_id IS NULL OR p_ride_at IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS' USING ERRCODE = 'P0400';
  END IF;

  IF v_clean_desc IS NULL OR char_length(v_clean_desc) < 1 OR char_length(v_clean_desc) > 200 THEN
    RAISE EXCEPTION 'INVALID_RIDE_DESCRIPTION' USING ERRCODE = 'P0400';
  END IF;

  IF p_total_paise IS NULL OR p_total_paise <= 0 OR p_total_paise > 10000000000 THEN
    RAISE EXCEPTION 'INVALID_TOTAL_PAISE' USING ERRCODE = 'P0400';
  END IF;

  IF p_split_type IS NULL OR p_split_type NOT IN ('equal', 'custom') THEN
    RAISE EXCEPTION 'INVALID_SPLIT_TYPE' USING ERRCODE = 'P0400';
  END IF;

  IF p_shares IS NULL OR jsonb_typeof(p_shares) <> 'array' OR jsonb_array_length(p_shares) = 0 THEN
    RAISE EXCEPTION 'SHARES_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Canonicalize shares sorted by member_id
  SELECT
    jsonb_agg(
      jsonb_build_object(
        'member_id', (elem->>'member_id')::uuid,
        'amount_paise', (elem->>'amount_paise')::bigint
      )
      ORDER BY (elem->>'member_id')::uuid::text ASC
    ),
    COALESCE(SUM((elem->>'amount_paise')::bigint), 0),
    count(*),
    count(DISTINCT (elem->>'member_id')::uuid)
  INTO v_sorted_shares, v_share_sum, v_share_count, v_distinct_count
  FROM jsonb_array_elements(p_shares) AS elem;

  IF v_share_count <> v_distinct_count THEN
    RAISE EXCEPTION 'DUPLICATE_SHARE_MEMBER' USING ERRCODE = 'P0400';
  END IF;

  IF v_share_sum <> p_total_paise THEN
    RAISE EXCEPTION 'SHARE_SUM_MISMATCH' USING ERRCODE = 'P0400';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_sorted_shares) AS s
    WHERE (s->>'amount_paise')::bigint <= 0
       OR (s->>'amount_paise')::bigint > 10000000000
  ) THEN
    RAISE EXCEPTION 'INVALID_SHARE_AMOUNT' USING ERRCODE = 'P0400';
  END IF;

  -- Enforce equal-split semantics server-side (deterministic remainder distribution)
  IF p_split_type = 'equal' THEN
    IF p_total_paise < v_share_count THEN
      RAISE EXCEPTION 'EQUAL_SPLIT_MISMATCH' USING ERRCODE = 'P0400';
    END IF;

    IF EXISTS (
      WITH expected AS (
        SELECT
          (s->>'member_id')::uuid AS member_id,
          (s->>'amount_paise')::bigint AS actual_paise,
          (p_total_paise / v_share_count) + CASE
            WHEN (row_number() OVER (ORDER BY (s->>'member_id')::uuid::text ASC) - 1) < (p_total_paise % v_share_count)
            THEN 1 ELSE 0
          END AS expected_paise
        FROM jsonb_array_elements(v_sorted_shares) AS s
      )
      SELECT 1 FROM expected WHERE actual_paise <> expected_paise
    ) THEN
      RAISE EXCEPTION 'EQUAL_SPLIT_MISMATCH' USING ERRCODE = 'P0400';
    END IF;
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_create_ride',
    'group_id', p_group_id,
    'paid_by_member_id', p_paid_by_member_id,
    'description', v_clean_desc,
    'ride_at', p_ride_at,
    'total_paise', p_total_paise,
    'split_type', p_split_type,
    'shares', v_sorted_shares
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_create_ride', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  -- Lock 2: Group advisory lock
  PERFORM private.acquire_group_lock(p_group_id);

  -- Lock 3: Caller active membership
  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  -- Lock payer & share member rows in ascending UUID order
  FOR v_member IN
    SELECT gm.*
    FROM   public.group_members gm
    WHERE  gm.group_id = p_group_id
      AND  gm.id IN (
        SELECT p_paid_by_member_id
        UNION
        SELECT (s->>'member_id')::uuid FROM jsonb_array_elements(v_sorted_shares) AS s
      )
    ORDER BY gm.id::text ASC
    FOR UPDATE
  LOOP
    IF v_member.left_at IS NOT NULL THEN
      RAISE EXCEPTION 'INACTIVE_GROUP_MEMBER' USING ERRCODE = 'P0409';
    END IF;
    IF v_member.id = p_paid_by_member_id THEN
      v_payer := v_member;
      v_payer_found := true;
    END IF;
  END LOOP;

  IF NOT v_payer_found THEN
    RAISE EXCEPTION 'PAYER_NOT_IN_GROUP' USING ERRCODE = 'P0404';
  END IF;

  -- Verify all share members were found active in this group
  IF (
    SELECT count(*)
    FROM   public.group_members gm
    WHERE  gm.group_id = p_group_id
      AND  gm.left_at IS NULL
      AND  gm.id IN (SELECT (s->>'member_id')::uuid FROM jsonb_array_elements(v_sorted_shares) AS s)
  ) <> v_share_count THEN
    RAISE EXCEPTION 'SHARE_MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0409';
  END IF;

  v_payer_name := private.resolve_member_display_name(v_payer.display_name, v_payer.display_name_override);

  INSERT INTO public.rides (
    group_id, created_by_member_id, paid_by_member_id, paid_by_name_snapshot,
    description, ride_at, total_paise, split_type, status, idempotency_key
  ) VALUES (
    p_group_id, v_caller.id, p_paid_by_member_id, v_payer_name,
    v_clean_desc, p_ride_at, p_total_paise, p_split_type, 'ACTIVE',
    'claim:' || v_claim_id::text
  )
  RETURNING id INTO v_ride_id;

  FOR v_share IN
    SELECT
      (s->>'member_id')::uuid AS member_id,
      (s->>'amount_paise')::bigint AS amount_paise
    FROM jsonb_array_elements(v_sorted_shares) AS s
    ORDER BY (s->>'member_id')::uuid::text ASC
  LOOP
    SELECT gm.display_name, gm.display_name_override
    INTO   v_member
    FROM   public.group_members gm
    WHERE  gm.id = v_share.member_id;

    v_member_name := private.resolve_member_display_name(v_member.display_name, v_member.display_name_override);

    INSERT INTO public.ride_shares (
      ride_id, group_id, member_id, member_name_snapshot, amount_paise
    ) VALUES (
      v_ride_id, p_group_id, v_share.member_id, v_member_name, v_share.amount_paise
    );

    IF v_share.member_id <> p_paid_by_member_id THEN
      INSERT INTO public.ledger_entries (
        event_id, group_id, type,
        from_member_id, from_member_name_snapshot,
        to_member_id, to_member_name_snapshot,
        amount_paise, ride_id, idempotency_key
      ) VALUES (
        'ride_charge:' || v_ride_id::text,
        p_group_id,
        'RIDE_CHARGE',
        v_share.member_id, v_member_name,
        p_paid_by_member_id, v_payer_name,
        v_share.amount_paise,
        v_ride_id,
        'ride_charge:' || v_ride_id::text || ':' || v_share.member_id::text
      );
    END IF;
  END LOOP;

  v_result := jsonb_build_object(
    'ride_id', v_ride_id,
    'group_id', p_group_id,
    'status', 'ACTIVE',
    'total_paise', p_total_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, v_ride_id, 'ACTIVE', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. rpc_report_payment (F-04: explicit NULL validation for p_payment_method)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_report_payment(
  p_group_id uuid,
  p_recipient_member_id uuid,
  p_amount_paise bigint,
  p_payment_method text,
  p_allocations jsonb,
  p_note text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_clean_note text;
  v_sorted_allocs jsonb;
  v_alloc_sum bigint := 0;
  v_alloc_count integer := 0;
  v_distinct_rides integer := 0;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_caller record;
  v_recipient record;
  v_caller_name text;
  v_recipient_name text;
  v_ride record;
  v_alloc record;
  v_debtor_share_paise bigint;
  v_already_allocated_paise bigint;
  v_available_paise bigint;
  v_settlement_id uuid;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();
  v_clean_note := NULLIF(btrim(p_note), '');

  IF p_group_id IS NULL OR p_recipient_member_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS' USING ERRCODE = 'P0400';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 10000000000 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT_PAISE' USING ERRCODE = 'P0400';
  END IF;

  IF p_payment_method IS NULL OR p_payment_method NOT IN ('CASH', 'MANUAL_UPI') THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_METHOD' USING ERRCODE = 'P0400';
  END IF;

  IF v_clean_note IS NOT NULL AND char_length(v_clean_note) > 280 THEN
    RAISE EXCEPTION 'INVALID_NOTE' USING ERRCODE = 'P0400';
  END IF;

  IF p_allocations IS NULL OR jsonb_typeof(p_allocations) <> 'array' OR jsonb_array_length(p_allocations) = 0 THEN
    RAISE EXCEPTION 'ALLOCATIONS_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Canonicalize allocations sorted by (ride_id, debtor_member_id, creditor_member_id)
  SELECT
    jsonb_agg(
      jsonb_build_object(
        'ride_id', (elem->>'ride_id')::uuid,
        'debtor_member_id', (elem->>'debtor_member_id')::uuid,
        'creditor_member_id', (elem->>'creditor_member_id')::uuid,
        'amount_paise', (elem->>'amount_paise')::bigint
      )
      ORDER BY
        (elem->>'ride_id')::uuid::text ASC,
        (elem->>'debtor_member_id')::uuid::text ASC,
        (elem->>'creditor_member_id')::uuid::text ASC
    ),
    COALESCE(SUM((elem->>'amount_paise')::bigint), 0),
    count(*),
    count(DISTINCT (elem->>'ride_id')::uuid)
  INTO v_sorted_allocs, v_alloc_sum, v_alloc_count, v_distinct_rides
  FROM jsonb_array_elements(p_allocations) AS elem;

  IF v_alloc_count <> v_distinct_rides THEN
    RAISE EXCEPTION 'DUPLICATE_RIDE_ALLOCATION' USING ERRCODE = 'P0400';
  END IF;

  IF v_alloc_sum <> p_amount_paise THEN
    RAISE EXCEPTION 'ALLOCATION_SUM_MISMATCH' USING ERRCODE = 'P0400';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_sorted_allocs) AS a
    WHERE (a->>'amount_paise')::bigint <= 0
       OR (a->>'amount_paise')::bigint > 10000000000
       OR (a->>'creditor_member_id')::uuid <> p_recipient_member_id
  ) THEN
    RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_report_payment',
    'group_id', p_group_id,
    'recipient_member_id', p_recipient_member_id,
    'amount_paise', p_amount_paise,
    'payment_method', p_payment_method,
    'note', v_clean_note,
    'allocations', v_sorted_allocs
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_report_payment', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  -- Lock 2: Group advisory lock
  PERFORM private.acquire_group_lock(p_group_id);

  -- Lock 3: Caller active membership
  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  IF v_caller.id = p_recipient_member_id THEN
    RAISE EXCEPTION 'CANNOT_PAY_SELF' USING ERRCODE = 'P0400';
  END IF;

  -- Verify every allocation's debtor is the caller (chk_settlements_reporter_is_payer)
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_sorted_allocs) AS a
    WHERE (a->>'debtor_member_id')::uuid <> v_caller.id
  ) THEN
    RAISE EXCEPTION 'REPORTER_MUST_BE_PAYER' USING ERRCODE = 'P0403';
  END IF;

  SELECT gm.*
  INTO   v_recipient
  FROM   public.group_members gm
  WHERE  gm.id = p_recipient_member_id
    AND  gm.group_id = p_group_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECIPIENT_NOT_ACTIVE_MEMBER' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 4: Referenced rides in ascending UUID order
  PERFORM 1
  FROM   public.rides r
  WHERE  r.group_id = p_group_id
    AND  r.id IN (SELECT (a->>'ride_id')::uuid FROM jsonb_array_elements(v_sorted_allocs) AS a)
  ORDER BY r.id::text ASC
  FOR UPDATE;

  -- Lock 5: Existing settlement_allocations for those rides in ascending UUID order
  PERFORM 1
  FROM   public.settlement_allocations sa
  WHERE  sa.group_id = p_group_id
    AND  sa.ride_id IN (SELECT (a->>'ride_id')::uuid FROM jsonb_array_elements(v_sorted_allocs) AS a)
  ORDER BY sa.id::text ASC
  FOR UPDATE;

  -- Lock 6: Revalidate each ride and available debt without join multiplication
  FOR v_alloc IN
    SELECT
      (a->>'ride_id')::uuid AS ride_id,
      (a->>'debtor_member_id')::uuid AS debtor_member_id,
      (a->>'creditor_member_id')::uuid AS creditor_member_id,
      (a->>'amount_paise')::bigint AS amount_paise
    FROM jsonb_array_elements(v_sorted_allocs) AS a
    ORDER BY (a->>'ride_id')::uuid::text ASC
  LOOP
    SELECT r.*
    INTO   v_ride
    FROM   public.rides r
    WHERE  r.id = v_alloc.ride_id
      AND  r.group_id = p_group_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RIDE_NOT_FOUND' USING ERRCODE = 'P0404';
    END IF;

    IF v_ride.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'RIDE_NOT_ACTIVE' USING ERRCODE = 'P0409';
    END IF;

    IF v_ride.paid_by_member_id <> p_recipient_member_id THEN
      RAISE EXCEPTION 'RIDE_CREDITOR_MISMATCH' USING ERRCODE = 'P0400';
    END IF;

    -- Step 1: Debtor's raw share (single row)
    SELECT rs.amount_paise
    INTO   v_debtor_share_paise
    FROM   public.ride_shares rs
    WHERE  rs.ride_id = v_alloc.ride_id
      AND  rs.group_id = p_group_id
      AND  rs.member_id = v_caller.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'NO_DEBT_ON_RIDE' USING ERRCODE = 'P0400';
    END IF;

    -- Step 2: Sum RESERVED + CONFIRMED allocations separately (no join)
    SELECT COALESCE(SUM(sa.amount_paise), 0)
    INTO   v_already_allocated_paise
    FROM   public.settlement_allocations sa
    WHERE  sa.ride_id = v_alloc.ride_id
      AND  sa.group_id = p_group_id
      AND  sa.debtor_member_id = v_caller.id
      AND  sa.creditor_member_id = p_recipient_member_id
      AND  sa.allocation_state IN ('RESERVED', 'CONFIRMED');

    v_available_paise := v_debtor_share_paise - v_already_allocated_paise;
    IF v_available_paise < v_alloc.amount_paise THEN
      RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_DEBT' USING ERRCODE = 'P0409';
    END IF;
  END LOOP;

  v_caller_name := private.resolve_member_display_name(v_caller.display_name, v_caller.display_name_override);
  v_recipient_name := private.resolve_member_display_name(v_recipient.display_name, v_recipient.display_name_override);

  INSERT INTO public.settlements (
    group_id,
    payer_member_id, payer_name_snapshot,
    recipient_member_id, recipient_name_snapshot,
    reported_by_member_id,
    amount_paise, status, payment_method, note,
    request_idempotency_key, confirmation_idempotency_key
  ) VALUES (
    p_group_id,
    v_caller.id, v_caller_name,
    p_recipient_member_id, v_recipient_name,
    v_caller.id,
    p_amount_paise, 'PENDING', p_payment_method, v_clean_note,
    'claim:' || v_claim_id::text,
    'pending:' || gen_random_uuid()::text
  )
  RETURNING id INTO v_settlement_id;

  INSERT INTO public.settlement_allocations (
    settlement_id, group_id, ride_id, debtor_member_id, creditor_member_id,
    amount_paise, allocation_state
  )
  SELECT
    v_settlement_id,
    p_group_id,
    (a->>'ride_id')::uuid,
    v_caller.id,
    p_recipient_member_id,
    (a->>'amount_paise')::bigint,
    'RESERVED'
  FROM jsonb_array_elements(v_sorted_allocs) AS a
  ORDER BY (a->>'ride_id')::uuid::text ASC;

  INSERT INTO public.notifications (
    group_id, recipient_user_id, notification_type, settlement_id,
    initiator_member_id, initiator_name_snapshot,
    counterparty_member_id, counterparty_name_snapshot,
    notification_recipient_member_id,
    amount_paise, payment_method, note, status
  ) VALUES (
    p_group_id,
    v_recipient.user_id,
    'PAYMENT_CONFIRMATION_REQUESTED',
    v_settlement_id,
    v_caller.id, v_caller_name,
    p_recipient_member_id, v_recipient_name,
    p_recipient_member_id,
    p_amount_paise, p_payment_method, v_clean_note, 'PENDING_CONFIRMATION'
  );

  v_result := jsonb_build_object(
    'settlement_id', v_settlement_id,
    'group_id', p_group_id,
    'status', 'PENDING',
    'amount_paise', p_amount_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, v_settlement_id, 'PENDING', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. rpc_confirm_refund (F-07: explicit IF NOT FOUND after settlement lock)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_confirm_refund(
  p_refund_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_group_id uuid;
  v_orig_settlement_id uuid;
  v_caller record;
  v_ride_ids uuid[];
  v_settlement record;
  v_refund record;
  v_non_reserved_count integer;
  v_reserved_sum bigint;
  v_ra record;
  v_source_alloc record;
  v_active_refund_sum bigint;
  v_refunder_user_id uuid;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_refund_id IS NULL THEN
    RAISE EXCEPTION 'REFUND_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_confirm_refund',
    'refund_id', p_refund_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_confirm_refund', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  SELECT rf.group_id, rf.original_settlement_id
  INTO   v_group_id, v_orig_settlement_id
  FROM   public.refunds rf
  WHERE  rf.id = p_refund_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 2: Group advisory lock
  PERFORM private.acquire_group_lock(v_group_id);

  -- Lock 3: Active membership
  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = v_group_id
    AND  gm.user_id = v_user_id
    AND  gm.left_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT ra.ride_id
    FROM   public.refund_allocations ra
    WHERE  ra.refund_id = p_refund_id
      AND  ra.group_id = v_group_id
    ORDER BY ra.ride_id ASC
  ) INTO v_ride_ids;

  -- Lock 4a: Source rides (asc id)
  IF array_length(v_ride_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.rides r
    WHERE  r.id = ANY(v_ride_ids)
      AND  r.group_id = v_group_id
    ORDER BY r.id::text ASC
    FOR UPDATE;
  END IF;

  -- Lock 4b: Original settlement
  SELECT s.*
  INTO   v_settlement
  FROM   public.settlements s
  WHERE  s.id = v_orig_settlement_id
    AND  s.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORIGINAL_SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 4c: Target refund
  SELECT rf.*
  INTO   v_refund
  FROM   public.refunds rf
  WHERE  rf.id = p_refund_id
    AND  rf.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 5a: Source settlement_allocations (asc id)
  IF array_length(v_ride_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = v_orig_settlement_id
      AND  sa.group_id = v_group_id
      AND  sa.ride_id = ANY(v_ride_ids)
    ORDER BY sa.id::text ASC
    FOR UPDATE;
  END IF;

  -- Lock 5b: Refund allocations for this settlement's rides (asc id)
  IF array_length(v_ride_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.refund_allocations ra
    WHERE  ra.settlement_id = v_orig_settlement_id
      AND  ra.group_id = v_group_id
      AND  ra.ride_id = ANY(v_ride_ids)
    ORDER BY ra.id::text ASC
    FOR UPDATE;
  END IF;

  -- Lock 6: Revalidate
  IF v_refund.status <> 'PENDING' THEN
    RAISE EXCEPTION 'REFUND_NOT_PENDING' USING ERRCODE = 'P0409';
  END IF;

  IF v_caller.id <> v_refund.receiving_member_id THEN
    RAISE EXCEPTION 'CONFIRMER_MUST_BE_REFUND_RECEIVER' USING ERRCODE = 'P0403';
  END IF;

  IF v_settlement.status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'ORIGINAL_SETTLEMENT_NOT_CONFIRMED' USING ERRCODE = 'P0409';
  END IF;

  SELECT
    count(*) FILTER (WHERE allocation_state <> 'RESERVED'),
    COALESCE(SUM(amount_paise) FILTER (WHERE allocation_state = 'RESERVED'), 0)
  INTO v_non_reserved_count, v_reserved_sum
  FROM public.refund_allocations
  WHERE refund_id = p_refund_id
    AND group_id = v_group_id;

  IF v_non_reserved_count > 0 OR v_reserved_sum <> v_refund.amount_paise THEN
    RAISE EXCEPTION 'REFUND_ALLOCATION_SUM_MISMATCH' USING ERRCODE = 'P0409';
  END IF;

  -- Revalidate each source allocation & capacity without join multiplication
  FOR v_ra IN
    SELECT ra.*
    FROM   public.refund_allocations ra
    WHERE  ra.refund_id = p_refund_id
      AND  ra.group_id = v_group_id
    ORDER BY ra.id::text ASC
  LOOP
    SELECT sa.*
    INTO   v_source_alloc
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = v_ra.settlement_id
      AND  sa.ride_id = v_ra.ride_id
      AND  sa.debtor_member_id = v_ra.debtor_member_id
      AND  sa.creditor_member_id = v_ra.creditor_member_id
      AND  sa.group_id = v_group_id;

    IF NOT FOUND OR v_source_alloc.allocation_state <> 'CONFIRMED' THEN
      RAISE EXCEPTION 'SOURCE_ALLOCATION_NOT_CONFIRMED' USING ERRCODE = 'P0409';
    END IF;

    SELECT COALESCE(SUM(ra2.amount_paise), 0)
    INTO   v_active_refund_sum
    FROM   public.refund_allocations ra2
    WHERE  ra2.settlement_id = v_ra.settlement_id
      AND  ra2.ride_id = v_ra.ride_id
      AND  ra2.debtor_member_id = v_ra.debtor_member_id
      AND  ra2.creditor_member_id = v_ra.creditor_member_id
      AND  ra2.group_id = v_group_id
      AND  ra2.allocation_state IN ('RESERVED', 'CONFIRMED');

    IF v_active_refund_sum > v_source_alloc.amount_paise THEN
      RAISE EXCEPTION 'INSUFFICIENT_REFUND_CAPACITY' USING ERRCODE = 'P0409';
    END IF;
  END LOOP;

  UPDATE public.refunds
  SET status = 'CONFIRMED',
      resolved_at = now(),
      confirmation_idempotency_key = 'claim:' || v_claim_id::text
  WHERE id = p_refund_id;

  UPDATE public.refund_allocations
  SET allocation_state = 'CONFIRMED',
      updated_at = now()
  WHERE refund_id = p_refund_id
    AND allocation_state = 'RESERVED';

  -- Ledger sign convention (src/utils/ledger.ts):
  -- SETTLEMENT_REFUNDED: balance[from] += X; balance[to] -= X
  -- Refunding member is from_member_id; Receiving member is to_member_id.
  INSERT INTO public.ledger_entries (
    event_id, group_id, type,
    from_member_id, from_member_name_snapshot,
    to_member_id, to_member_name_snapshot,
    amount_paise, refund_id, idempotency_key
  ) VALUES (
    'settlement_refunded:' || p_refund_id::text,
    v_group_id,
    'SETTLEMENT_REFUNDED',
    v_refund.refunding_member_id, v_refund.refunding_name_snapshot,
    v_refund.receiving_member_id, v_refund.receiving_name_snapshot,
    v_refund.amount_paise,
    p_refund_id,
    'settlement_refunded:' || p_refund_id::text
  );

  SELECT gm.user_id
  INTO   v_refunder_user_id
  FROM   public.group_members gm
  WHERE  gm.id = v_refund.refunding_member_id;

  INSERT INTO public.notifications (
    group_id, recipient_user_id, notification_type, refund_id,
    initiator_member_id, initiator_name_snapshot,
    counterparty_member_id, counterparty_name_snapshot,
    notification_recipient_member_id,
    amount_paise, note, status, resolved_at
  ) VALUES (
    v_group_id,
    v_refunder_user_id,
    'REFUND_CONFIRMED',
    p_refund_id,
    v_refund.refunding_member_id, v_refund.refunding_name_snapshot,
    v_refund.receiving_member_id, v_refund.receiving_name_snapshot,
    v_refund.refunding_member_id,
    v_refund.amount_paise,
    v_refund.note,
    'CONFIRMED',
    now()
  );

  v_result := jsonb_build_object(
    'refund_id', p_refund_id,
    'group_id', v_group_id,
    'status', 'CONFIRMED',
    'amount_paise', v_refund.amount_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, p_refund_id, 'CONFIRMED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. Preserve explicit execution privileges on replaced RPCs
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rpc_leave_group(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_remove_group_member(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_change_member_role(uuid, uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_create_ride(uuid, uuid, text, timestamptz, bigint, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_confirm_refund(uuid, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.rpc_leave_group(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_remove_group_member(uuid, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_change_member_role(uuid, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_create_ride(uuid, uuid, text, timestamptz, bigint, text, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_confirm_refund(uuid, text) TO authenticated;
