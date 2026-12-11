-- ============================================================================
-- BHARDE. V1 — Payment Recipient Snapshot Security Tightening (Prepared-Only Migration)
-- ============================================================================
-- Scope:
--   1. Replaces public.rpc_report_payment to eliminate caller-supplied p_recipient_upi_id
--      parameter entirely.
--   2. Enforces that recipient_upi_id_snapshot and recipient_qr_path_snapshot are ALWAYS
--      and exclusively derived server-side from the verified public.user_payment_details
--      record of the authoritative recipient (v_recipient.user_id).
--   3. Prevents any malicious payer or client caller from substituting an arbitrary UPI ID
--      in place of the trusted recipient's saved payment profile.
--   4. Preserves all legitimate cash reporting, saved UPI ID/QR workflows, member authorization,
--      idempotency, allocation validation, and ledger guarantees.
--
-- Prepared-Only Execution Note:
--   This migration is prepared for future review and must NOT be automatically executed
--   or added to active migration runner execution arrays without explicit approval.
-- ============================================================================

DROP FUNCTION IF EXISTS public.rpc_report_payment(
  uuid, uuid, bigint, text, jsonb, text, text, text
);
DROP FUNCTION IF EXISTS public.rpc_report_payment(
  uuid, uuid, bigint, text, jsonb, text, text
);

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
  v_recipient_payment_details record;
  v_upi_snapshot text;
  v_qr_snapshot text;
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

    SELECT rs.amount_paise
    INTO   v_debtor_share_paise
    FROM   public.ride_shares rs
    WHERE  rs.ride_id = v_alloc.ride_id
      AND  rs.group_id = p_group_id
      AND  rs.member_id = v_caller.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'NO_DEBT_ON_RIDE' USING ERRCODE = 'P0400';
    END IF;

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

  -- Snapshot verified receiver UPI destination (exclusively from verified user_payment_details)
  IF p_payment_method = 'MANUAL_UPI' THEN
    SELECT upd.upi_id, upd.upi_qr_path
    INTO   v_recipient_payment_details
    FROM   public.user_payment_details upd
    WHERE  upd.user_id = v_recipient.user_id;

    v_upi_snapshot := v_recipient_payment_details.upi_id;
    v_qr_snapshot := v_recipient_payment_details.upi_qr_path;
  ELSE
    v_upi_snapshot := NULL;
    v_qr_snapshot := NULL;
  END IF;

  v_caller_name := private.resolve_member_display_name(v_caller.display_name, v_caller.display_name_override);
  v_recipient_name := private.resolve_member_display_name(v_recipient.display_name, v_recipient.display_name_override);

  INSERT INTO public.settlements (
    group_id,
    payer_member_id, payer_name_snapshot,
    recipient_member_id, recipient_name_snapshot,
    reported_by_member_id,
    amount_paise, status, payment_method, note,
    recipient_upi_id_snapshot, recipient_qr_path_snapshot,
    request_idempotency_key, confirmation_idempotency_key
  ) VALUES (
    p_group_id,
    v_caller.id, v_caller_name,
    p_recipient_member_id, v_recipient_name,
    v_caller.id,
    p_amount_paise, 'PENDING', p_payment_method, v_clean_note,
    v_upi_snapshot, v_qr_snapshot,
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
    v_caller.id,
    v_caller_name,
    v_recipient.id,
    v_recipient_name,
    v_recipient.id,
    p_amount_paise,
    p_payment_method,
    v_clean_note,
    'PENDING_CONFIRMATION'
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

REVOKE ALL ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_report_payment(uuid, uuid, bigint, text, jsonb, text, text) TO authenticated;
