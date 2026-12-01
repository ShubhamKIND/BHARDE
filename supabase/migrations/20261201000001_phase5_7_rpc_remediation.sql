-- ============================================================================
-- BHARDE. Phase 5.7 — Approved Financial RPC Remediation (Forward-Only)
-- ============================================================================
-- Implements only the four approved financial RPC defects without changing
-- table schemas, constraints, indexes, RLS policies, triggers, or unrelated RPCs:
--   1. RPC-001 (rpc_cancel_ride):
--      Safely bound automatically voided payment notification notes to <= 280
--      characters using char_length() and left() while preserving prefix/suffix.
--   2. RPC-002 (rpc_report_refund, rpc_confirm_refund):
--      Require every referenced ride to have status = 'CANCELLED'
--      (RIDE_NOT_CANCELLED, P0409), preserving exact-pair RIDE_REVERSAL checks
--      and allowing rpc_reject_refund to release pre-existing pending refunds.
--   3. RPC-003 (rpc_report_payment, rpc_report_refund):
--      Add structural, UUID (22P02 -> P0400 INVALID_ALLOCATION_ENTRY), and
--      bigint (22P02/22003 -> P0400 INVALID_ALLOCATION_ENTRY) validation before
--      canonicalization and idempotency claims, plus IS DISTINCT FROM party checks.
--   4. RPC-004 (rpc_report_refund):
--      Lock receiving group_members row FOR UPDATE and require left_at IS NULL
--      (RECEIVING_MEMBER_NOT_ACTIVE, P0409) before inserting refund records.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. rpc_cancel_ride (RPC-001)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_cancel_ride(
  p_ride_id uuid,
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
  v_caller record;
  v_ride record;
  v_affected_settlement_ids uuid[];
  v_settlement record;
  v_payer_user_id uuid;
  v_charge record;
  v_rejected_count integer := 0;
  v_note_prefix text := 'Automatically voided because ride "';
  v_note_suffix text := '" was cancelled. Please submit a new payment for any remaining valid rides.';
  v_max_desc_len integer;
  v_safe_desc text;
  v_void_note text;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_ride_id IS NULL THEN
    RAISE EXCEPTION 'RIDE_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_cancel_ride',
    'ride_id', p_ride_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_cancel_ride', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  -- Non-locking lookup to discover group_id before acquiring Lock 2
  SELECT r.group_id
  INTO   v_group_id
  FROM   public.rides r
  WHERE  r.id = p_ride_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RIDE_NOT_FOUND' USING ERRCODE = 'P0404';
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

  -- Lock 4a: Target ride
  SELECT r.*
  INTO   v_ride
  FROM   public.rides r
  WHERE  r.id = p_ride_id
    AND  r.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RIDE_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  IF v_ride.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'RIDE_ALREADY_CANCELLED' USING ERRCODE = 'P0409';
  END IF;

  -- Authorization: creator, payer, or group ADMIN
  IF v_caller.id <> v_ride.created_by_member_id
     AND v_caller.id <> v_ride.paid_by_member_id
     AND v_caller.role <> 'ADMIN' THEN
    RAISE EXCEPTION 'NOT_AUTHORIZED_TO_CANCEL_RIDE' USING ERRCODE = 'P0403';
  END IF;

  -- Discover affected PENDING settlements containing RESERVED allocations for this ride
  SELECT ARRAY(
    SELECT DISTINCT s.id
    FROM   public.settlement_allocations sa
    JOIN   public.settlements s ON s.id = sa.settlement_id
    WHERE  sa.ride_id = p_ride_id
      AND  sa.group_id = v_group_id
      AND  sa.allocation_state = 'RESERVED'
      AND  s.status = 'PENDING'
    ORDER BY s.id ASC
  ) INTO v_affected_settlement_ids;

  -- Lock 4b: Affected PENDING settlements in ascending UUID order
  IF array_length(v_affected_settlement_ids, 1) IS NOT NULL THEN
    -- Compose <= 280 char cancellation notice preserving multibyte boundaries
    v_max_desc_len := 280 - char_length(v_note_prefix) - char_length(v_note_suffix);
    IF char_length(v_ride.description) > v_max_desc_len THEN
      v_safe_desc := left(v_ride.description, GREATEST(v_max_desc_len - 3, 0)) || '...';
    ELSE
      v_safe_desc := v_ride.description;
    END IF;
    v_void_note := v_note_prefix || v_safe_desc || v_note_suffix;

    PERFORM 1
    FROM   public.settlements s
    WHERE  s.id = ANY(v_affected_settlement_ids)
    ORDER BY s.id::text ASC
    FOR UPDATE;

    -- Lock 5: All RESERVED settlement_allocations belonging to those settlements (including other rides)
    PERFORM 1
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = ANY(v_affected_settlement_ids)
      AND  sa.allocation_state = 'RESERVED'
    ORDER BY sa.id::text ASC
    FOR UPDATE;

    -- Lock 6a: Reject each affected PENDING settlement, release all its RESERVED allocations, notify payer
    FOR v_settlement IN
      SELECT s.*
      FROM   public.settlements s
      WHERE  s.id = ANY(v_affected_settlement_ids)
        AND  s.status = 'PENDING'
      ORDER BY s.id::text ASC
    LOOP
      UPDATE public.settlements
      SET status = 'REJECTED',
          resolved_at = now(),
          confirmation_idempotency_key = 'void:' || v_claim_id::text || ':' || v_settlement.id::text
      WHERE id = v_settlement.id;

      UPDATE public.settlement_allocations
      SET allocation_state = 'RELEASED',
          updated_at = now()
      WHERE settlement_id = v_settlement.id
        AND allocation_state = 'RESERVED';

      SELECT gm.user_id
      INTO   v_payer_user_id
      FROM   public.group_members gm
      WHERE  gm.id = v_settlement.payer_member_id;

      INSERT INTO public.notifications (
        group_id, recipient_user_id, notification_type, settlement_id,
        initiator_member_id, initiator_name_snapshot,
        counterparty_member_id, counterparty_name_snapshot,
        notification_recipient_member_id,
        amount_paise, payment_method, note, status, resolved_at
      ) VALUES (
        v_group_id,
        v_payer_user_id,
        'PAYMENT_REJECTED',
        v_settlement.id,
        v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
        v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
        v_settlement.payer_member_id,
        v_settlement.amount_paise,
        v_settlement.payment_method,
        v_void_note,
        'REJECTED',
        now()
      )
      ON CONFLICT (settlement_id, notification_type) WHERE settlement_id IS NOT NULL
      DO NOTHING;

      v_rejected_count := v_rejected_count + 1;
    END LOOP;
  END IF;

  -- Note: CONFIRMED settlements and their CONFIRMED allocations are intentionally untouched!

  -- Lock 6b: Append RIDE_REVERSAL ledger entries (one per original RIDE_CHARGE)
  FOR v_charge IN
    SELECT le.*
    FROM   public.ledger_entries le
    WHERE  le.ride_id = p_ride_id
      AND  le.group_id = v_group_id
      AND  le.type = 'RIDE_CHARGE'
    ORDER BY le.created_at ASC, le.id ASC
  LOOP
    INSERT INTO public.ledger_entries (
      event_id, group_id, type,
      from_member_id, from_member_name_snapshot,
      to_member_id, to_member_name_snapshot,
      amount_paise, ride_id, idempotency_key
    ) VALUES (
      'ride_reversal:' || p_ride_id::text,
      v_group_id,
      'RIDE_REVERSAL',
      v_charge.to_member_id, v_charge.to_member_name_snapshot,
      v_charge.from_member_id, v_charge.from_member_name_snapshot,
      v_charge.amount_paise,
      p_ride_id,
      'ride_reversal:' || p_ride_id::text || ':' || v_charge.from_member_id::text
    );
  END LOOP;

  -- Lock 6c: Mark ride CANCELLED
  UPDATE public.rides
  SET status = 'CANCELLED',
      cancelled_at = now(),
      cancelled_by_member_id = v_caller.id
  WHERE id = p_ride_id;

  v_result := jsonb_build_object(
    'ride_id', p_ride_id,
    'group_id', v_group_id,
    'status', 'CANCELLED',
    'rejected_pending_settlements', v_rejected_count
  );

  PERFORM private.complete_idempotency(v_claim_id, p_ride_id, 'CANCELLED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. rpc_report_payment (RPC-003 + preserves Phase 5.3.2 F-04 NULL check)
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
  v_elem jsonb;
  v_parsed_uuid uuid;
  v_parsed_amount bigint;
  v_sorted_allocs jsonb;
  v_alloc_sum numeric := 0;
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

  -- Structural, UUID, and bigint validation before canonicalization/idempotency
  FOR v_elem IN
    SELECT t.elem
    FROM jsonb_array_elements(p_allocations) AS t(elem)
  LOOP
    IF v_elem IS NULL OR jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END IF;

    IF NOT (v_elem ? 'ride_id')
       OR jsonb_typeof(v_elem->'ride_id') <> 'string'
       OR char_length(btrim(v_elem->>'ride_id')) = 0
       OR NOT (v_elem ? 'debtor_member_id')
       OR jsonb_typeof(v_elem->'debtor_member_id') <> 'string'
       OR char_length(btrim(v_elem->>'debtor_member_id')) = 0
       OR NOT (v_elem ? 'creditor_member_id')
       OR jsonb_typeof(v_elem->'creditor_member_id') <> 'string'
       OR char_length(btrim(v_elem->>'creditor_member_id')) = 0
       OR NOT (v_elem ? 'amount_paise')
       OR jsonb_typeof(v_elem->'amount_paise') NOT IN ('number', 'string')
       OR char_length(btrim(v_elem->>'amount_paise')) = 0 THEN
      RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END IF;

    BEGIN
      v_parsed_uuid := (v_elem->>'ride_id')::uuid;
      v_parsed_uuid := (v_elem->>'debtor_member_id')::uuid;
      v_parsed_uuid := (v_elem->>'creditor_member_id')::uuid;
      v_parsed_amount := (v_elem->>'amount_paise')::bigint;
    EXCEPTION
      WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END;
  END LOOP;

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
       OR (a->>'creditor_member_id')::uuid IS DISTINCT FROM p_recipient_member_id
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
    WHERE (a->>'debtor_member_id')::uuid IS DISTINCT FROM v_caller.id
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

    IF v_ride.paid_by_member_id IS DISTINCT FROM p_recipient_member_id THEN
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
-- 3. rpc_report_refund (RPC-002 B1 + RPC-003 + RPC-004)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_report_refund(
  p_original_settlement_id uuid,
  p_amount_paise bigint,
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
  v_elem jsonb;
  v_parsed_uuid uuid;
  v_parsed_amount bigint;
  v_sorted_allocs jsonb;
  v_alloc_sum numeric := 0;
  v_alloc_count integer := 0;
  v_distinct_rides integer := 0;
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_group_id uuid;
  v_caller record;
  v_settlement record;
  v_receiver record;
  v_ride_ids uuid[];
  v_alloc record;
  v_ride record;
  v_source_alloc record;
  v_already_refunded bigint;
  v_available_refund bigint;
  v_refund_id uuid;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();
  v_clean_note := NULLIF(btrim(p_note), '');

  IF p_original_settlement_id IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 10000000000 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT_PAISE' USING ERRCODE = 'P0400';
  END IF;

  IF v_clean_note IS NOT NULL AND char_length(v_clean_note) > 280 THEN
    RAISE EXCEPTION 'INVALID_NOTE' USING ERRCODE = 'P0400';
  END IF;

  IF p_allocations IS NULL OR jsonb_typeof(p_allocations) <> 'array' OR jsonb_array_length(p_allocations) = 0 THEN
    RAISE EXCEPTION 'ALLOCATIONS_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Structural, UUID, and bigint validation before canonicalization/idempotency
  FOR v_elem IN
    SELECT t.elem
    FROM jsonb_array_elements(p_allocations) AS t(elem)
  LOOP
    IF v_elem IS NULL OR jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END IF;

    IF NOT (v_elem ? 'ride_id')
       OR jsonb_typeof(v_elem->'ride_id') <> 'string'
       OR char_length(btrim(v_elem->>'ride_id')) = 0
       OR NOT (v_elem ? 'debtor_member_id')
       OR jsonb_typeof(v_elem->'debtor_member_id') <> 'string'
       OR char_length(btrim(v_elem->>'debtor_member_id')) = 0
       OR NOT (v_elem ? 'creditor_member_id')
       OR jsonb_typeof(v_elem->'creditor_member_id') <> 'string'
       OR char_length(btrim(v_elem->>'creditor_member_id')) = 0
       OR NOT (v_elem ? 'amount_paise')
       OR jsonb_typeof(v_elem->'amount_paise') NOT IN ('number', 'string')
       OR char_length(btrim(v_elem->>'amount_paise')) = 0 THEN
      RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END IF;

    BEGIN
      v_parsed_uuid := (v_elem->>'ride_id')::uuid;
      v_parsed_uuid := (v_elem->>'debtor_member_id')::uuid;
      v_parsed_uuid := (v_elem->>'creditor_member_id')::uuid;
      v_parsed_amount := (v_elem->>'amount_paise')::bigint;
    EXCEPTION
      WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION 'INVALID_ALLOCATION_ENTRY' USING ERRCODE = 'P0400';
    END;
  END LOOP;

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
  ) THEN
    RAISE EXCEPTION 'INVALID_ALLOCATION_AMOUNT' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_report_refund',
    'original_settlement_id', p_original_settlement_id,
    'amount_paise', p_amount_paise,
    'note', v_clean_note,
    'allocations', v_sorted_allocs
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_report_refund', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  -- Non-locking lookup to discover group_id before Lock 2
  SELECT s.group_id
  INTO   v_group_id
  FROM   public.settlements s
  WHERE  s.id = p_original_settlement_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORIGINAL_SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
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
    SELECT DISTINCT (a->>'ride_id')::uuid
    FROM   jsonb_array_elements(v_sorted_allocs) AS a
    ORDER BY (a->>'ride_id')::uuid ASC
  ) INTO v_ride_ids;

  -- Lock 4a: Source rides (asc id)
  PERFORM 1
  FROM   public.rides r
  WHERE  r.id = ANY(v_ride_ids)
    AND  r.group_id = v_group_id
  ORDER BY r.id::text ASC
  FOR UPDATE;

  -- Lock 4b: Original settlement
  SELECT s.*
  INTO   v_settlement
  FROM   public.settlements s
  WHERE  s.id = p_original_settlement_id
    AND  s.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORIGINAL_SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 5a: Source settlement_allocations (asc id)
  PERFORM 1
  FROM   public.settlement_allocations sa
  WHERE  sa.settlement_id = p_original_settlement_id
    AND  sa.group_id = v_group_id
    AND  sa.ride_id = ANY(v_ride_ids)
  ORDER BY sa.id::text ASC
  FOR UPDATE;

  -- Lock 5b: Existing refund_allocations for those source allocations (asc id)
  PERFORM 1
  FROM   public.refund_allocations ra
  WHERE  ra.settlement_id = p_original_settlement_id
    AND  ra.group_id = v_group_id
    AND  ra.ride_id = ANY(v_ride_ids)
  ORDER BY ra.id::text ASC
  FOR UPDATE;

  -- Lock 6: Revalidate
  IF v_settlement.status <> 'CONFIRMED' THEN
    RAISE EXCEPTION 'ORIGINAL_SETTLEMENT_NOT_CONFIRMED' USING ERRCODE = 'P0409';
  END IF;

  -- Refunding member must be the original settlement recipient
  IF v_caller.id <> v_settlement.recipient_member_id THEN
    RAISE EXCEPTION 'REFUNDER_MUST_BE_ORIGINAL_RECIPIENT' USING ERRCODE = 'P0403';
  END IF;

  -- Lock receiving membership row and ensure active status (RPC-004)
  SELECT gm.*
  INTO   v_receiver
  FROM   public.group_members gm
  WHERE  gm.id = v_settlement.payer_member_id
    AND  gm.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECEIVING_MEMBER_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  IF v_receiver.left_at IS NOT NULL THEN
    RAISE EXCEPTION 'RECEIVING_MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0409';
  END IF;

  -- Validate each allocation separately (no join multiplication)
  FOR v_alloc IN
    SELECT
      (a->>'ride_id')::uuid AS ride_id,
      (a->>'debtor_member_id')::uuid AS debtor_member_id,
      (a->>'creditor_member_id')::uuid AS creditor_member_id,
      (a->>'amount_paise')::bigint AS amount_paise
    FROM jsonb_array_elements(v_sorted_allocs) AS a
    ORDER BY (a->>'ride_id')::uuid::text ASC
  LOOP
    IF v_alloc.debtor_member_id IS DISTINCT FROM v_settlement.payer_member_id
       OR v_alloc.creditor_member_id IS DISTINCT FROM v_settlement.recipient_member_id THEN
      RAISE EXCEPTION 'REFUND_ALLOCATION_PARTY_MISMATCH' USING ERRCODE = 'P0400';
    END IF;

    SELECT r.*
    INTO   v_ride
    FROM   public.rides r
    WHERE  r.id = v_alloc.ride_id
      AND  r.group_id = v_group_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RIDE_NOT_FOUND' USING ERRCODE = 'P0404';
    END IF;

    -- Refunds are strictly limited to cancelled rides (RPC-002 B1)
    IF v_ride.status IS DISTINCT FROM 'CANCELLED' THEN
      RAISE EXCEPTION 'RIDE_NOT_CANCELLED' USING ERRCODE = 'P0409';
    END IF;

    -- Verify exact-pair reversal matching original RIDE_CHARGE amount
    IF NOT EXISTS (
      SELECT 1
      FROM   public.ledger_entries le_charge
      JOIN   public.ledger_entries le_rev
        ON   le_rev.ride_id        = le_charge.ride_id
       AND   le_rev.group_id       = le_charge.group_id
       AND   le_rev.type           = 'RIDE_REVERSAL'
       AND   le_rev.from_member_id = le_charge.to_member_id
       AND   le_rev.to_member_id   = le_charge.from_member_id
       AND   le_rev.amount_paise   = le_charge.amount_paise
      WHERE  le_charge.ride_id        = v_ride.id
        AND  le_charge.group_id       = v_group_id
        AND  le_charge.type           = 'RIDE_CHARGE'
        AND  le_charge.from_member_id = v_alloc.debtor_member_id
        AND  le_charge.to_member_id   = v_alloc.creditor_member_id
    ) THEN
      RAISE EXCEPTION 'CANCELLED_RIDE_MISSING_REVERSAL' USING ERRCODE = 'P0409';
    END IF;

    SELECT sa.*
    INTO   v_source_alloc
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = p_original_settlement_id
      AND  sa.ride_id = v_alloc.ride_id
      AND  sa.debtor_member_id = v_alloc.debtor_member_id
      AND  sa.creditor_member_id = v_alloc.creditor_member_id
      AND  sa.group_id = v_group_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'SOURCE_ALLOCATION_NOT_FOUND' USING ERRCODE = 'P0404';
    END IF;

    IF v_source_alloc.allocation_state <> 'CONFIRMED' THEN
      RAISE EXCEPTION 'SOURCE_ALLOCATION_NOT_CONFIRMED' USING ERRCODE = 'P0409';
    END IF;

    -- Aggregate active refund allocations separately (no join)
    SELECT COALESCE(SUM(ra.amount_paise), 0)
    INTO   v_already_refunded
    FROM   public.refund_allocations ra
    WHERE  ra.settlement_id = p_original_settlement_id
      AND  ra.ride_id = v_alloc.ride_id
      AND  ra.debtor_member_id = v_alloc.debtor_member_id
      AND  ra.creditor_member_id = v_alloc.creditor_member_id
      AND  ra.group_id = v_group_id
      AND  ra.allocation_state IN ('RESERVED', 'CONFIRMED');

    v_available_refund := v_source_alloc.amount_paise - v_already_refunded;
    IF v_available_refund < v_alloc.amount_paise THEN
      RAISE EXCEPTION 'INSUFFICIENT_REFUND_CAPACITY' USING ERRCODE = 'P0409';
    END IF;
  END LOOP;

  INSERT INTO public.refunds (
    group_id, original_settlement_id,
    refunding_member_id, refunding_name_snapshot,
    receiving_member_id, receiving_name_snapshot,
    reported_by_member_id,
    amount_paise, status, note,
    request_idempotency_key, confirmation_idempotency_key
  ) VALUES (
    v_group_id, p_original_settlement_id,
    v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
    v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
    v_caller.id,
    p_amount_paise, 'PENDING', v_clean_note,
    'claim:' || v_claim_id::text,
    'pending:' || gen_random_uuid()::text
  )
  RETURNING id INTO v_refund_id;

  INSERT INTO public.refund_allocations (
    refund_id, settlement_id, group_id, ride_id,
    debtor_member_id, creditor_member_id,
    amount_paise, allocation_state
  )
  SELECT
    v_refund_id,
    p_original_settlement_id,
    v_group_id,
    (a->>'ride_id')::uuid,
    (a->>'debtor_member_id')::uuid,
    (a->>'creditor_member_id')::uuid,
    (a->>'amount_paise')::bigint,
    'RESERVED'
  FROM jsonb_array_elements(v_sorted_allocs) AS a
  ORDER BY (a->>'ride_id')::uuid::text ASC;

  INSERT INTO public.notifications (
    group_id, recipient_user_id, notification_type, refund_id,
    initiator_member_id, initiator_name_snapshot,
    counterparty_member_id, counterparty_name_snapshot,
    notification_recipient_member_id,
    amount_paise, note, status
  ) VALUES (
    v_group_id,
    v_receiver.user_id,
    'REFUND_CONFIRMATION_REQUESTED',
    v_refund_id,
    v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
    v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
    v_settlement.payer_member_id,
    p_amount_paise, v_clean_note, 'PENDING_CONFIRMATION'
  );

  v_result := jsonb_build_object(
    'refund_id', v_refund_id,
    'original_settlement_id', p_original_settlement_id,
    'group_id', v_group_id,
    'status', 'PENDING',
    'amount_paise', p_amount_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, v_refund_id, 'PENDING', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. rpc_confirm_refund (RPC-002 B2 + preserves Phase 5.3.2 F-07)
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

  -- Defense-in-depth: prevent confirming any refund referencing a non-cancelled ride (RPC-002 B2)
  IF EXISTS (
    SELECT 1
    FROM   public.rides r
    WHERE  r.id = ANY(v_ride_ids)
      AND  r.group_id = v_group_id
      AND  r.status IS DISTINCT FROM 'CANCELLED'
  ) THEN
    RAISE EXCEPTION 'RIDE_NOT_CANCELLED' USING ERRCODE = 'P0409';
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
-- 5. Preserve explicit execution privileges on replaced RPCs
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rpc_cancel_ride(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_report_refund(uuid, bigint, jsonb, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_confirm_refund(uuid, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.rpc_cancel_ride(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_report_refund(uuid, bigint, jsonb, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_confirm_refund(uuid, text) TO authenticated;
