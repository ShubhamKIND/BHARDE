-- ============================================================================
-- BHARDE. Phase 5.10B — Payment Notification Integrity Migration (Forward-Only)
-- ============================================================================
-- Resolves the receiver's PAYMENT_CONFIRMATION_REQUESTED notification whenever
-- its linked settlement is resolved by:
--   1. public.rpc_confirm_payment (latest: 20261128000005_phase5_3_1_rpcs.sql)
--   2. public.rpc_reject_payment  (latest: 20261128000005_phase5_3_1_rpcs.sql)
--   3. public.rpc_cancel_ride     (latest: 20261201000001_phase5_7_rpc_remediation.sql)
--
-- Scope & safety guarantees:
--   - Does NOT change table schemas, columns, constraints, indexes, or RLS.
--   - Does NOT change RPC signatures, return payloads, auth checks, or locks.
--   - Does NOT change settlement amounts, allocations, ledger entries, or
--     idempotency behavior.
--   - Updates only notification_type = 'PAYMENT_CONFIRMATION_REQUESTED' AND
--     status = 'PENDING_CONFIRMATION' for the resolved settlement_id, leaving
--     payer terminal notifications (PAYMENT_CONFIRMED / PAYMENT_REJECTED) and
--     already-resolved notifications untouched.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.rpc_confirm_payment(uuid, text)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_confirm_payment(
  p_settlement_id uuid,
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
  v_ride_ids uuid[];
  v_settlement record;
  v_released_count integer;
  v_non_reserved_count integer;
  v_reserved_sum bigint;
  v_payer_user_id uuid;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();

  IF p_settlement_id IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_confirm_payment',
    'settlement_id', p_settlement_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_confirm_payment', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  -- Non-locking lookup to discover group_id before Lock 2
  SELECT s.group_id
  INTO   v_group_id
  FROM   public.settlements s
  WHERE  s.id = p_settlement_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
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

  -- Non-locking lookup of referenced rides after Lock 2
  SELECT ARRAY(
    SELECT DISTINCT sa.ride_id
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = p_settlement_id
      AND  sa.group_id = v_group_id
    ORDER BY sa.ride_id ASC
  ) INTO v_ride_ids;

  -- Lock 4a: Referenced rides (asc id)
  IF array_length(v_ride_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.rides r
    WHERE  r.id = ANY(v_ride_ids)
      AND  r.group_id = v_group_id
    ORDER BY r.id::text ASC
    FOR UPDATE;
  END IF;

  -- Lock 4b: Settlement
  SELECT s.*
  INTO   v_settlement
  FROM   public.settlements s
  WHERE  s.id = p_settlement_id
    AND  s.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 5: Settlement allocations (asc id)
  PERFORM 1
  FROM   public.settlement_allocations sa
  WHERE  sa.settlement_id = p_settlement_id
    AND  sa.group_id = v_group_id
  ORDER BY sa.id::text ASC
  FOR UPDATE;

  -- Lock 6: Revalidate
  IF v_settlement.status <> 'PENDING' THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_PENDING' USING ERRCODE = 'P0409';
  END IF;

  IF v_caller.id <> v_settlement.recipient_member_id THEN
    RAISE EXCEPTION 'CONFIRMER_MUST_BE_RECIPIENT' USING ERRCODE = 'P0403';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM   public.rides r
    WHERE  r.id = ANY(v_ride_ids)
      AND  r.status <> 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'REFERENCED_RIDE_NOT_ACTIVE' USING ERRCODE = 'P0409';
  END IF;

  SELECT
    count(*) FILTER (WHERE allocation_state = 'RELEASED'),
    count(*) FILTER (WHERE allocation_state <> 'RESERVED'),
    COALESCE(SUM(amount_paise) FILTER (WHERE allocation_state = 'RESERVED'), 0)
  INTO v_released_count, v_non_reserved_count, v_reserved_sum
  FROM public.settlement_allocations
  WHERE settlement_id = p_settlement_id
    AND group_id = v_group_id;

  IF v_released_count > 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_HAS_RELEASED_ALLOCATIONS' USING ERRCODE = 'P0409';
  END IF;

  IF v_non_reserved_count > 0 OR v_reserved_sum <> v_settlement.amount_paise THEN
    RAISE EXCEPTION 'SETTLEMENT_ALLOCATION_SUM_MISMATCH' USING ERRCODE = 'P0409';
  END IF;

  UPDATE public.settlements
  SET status = 'CONFIRMED',
      resolved_at = now(),
      confirmation_idempotency_key = 'claim:' || v_claim_id::text
  WHERE id = p_settlement_id;

  UPDATE public.settlement_allocations
  SET allocation_state = 'CONFIRMED',
      updated_at = now()
  WHERE settlement_id = p_settlement_id
    AND allocation_state = 'RESERVED';

  -- Ledger sign convention (src/utils/ledger.ts):
  -- SETTLEMENT_CONFIRMED: balance[from] += X; balance[to] -= X
  -- Payer (debtor) is from_member_id; Recipient (creditor) is to_member_id.
  INSERT INTO public.ledger_entries (
    event_id, group_id, type,
    from_member_id, from_member_name_snapshot,
    to_member_id, to_member_name_snapshot,
    amount_paise, settlement_id, idempotency_key
  ) VALUES (
    'settlement_confirmed:' || p_settlement_id::text,
    v_group_id,
    'SETTLEMENT_CONFIRMED',
    v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
    v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
    v_settlement.amount_paise,
    p_settlement_id,
    'settlement_confirmed:' || p_settlement_id::text
  );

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
    'PAYMENT_CONFIRMED',
    p_settlement_id,
    v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
    v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
    v_settlement.payer_member_id,
    v_settlement.amount_paise,
    v_settlement.payment_method,
    v_settlement.note,
    'CONFIRMED',
    now()
  );

  UPDATE public.notifications
  SET status = 'CONFIRMED',
      resolved_at = now()
  WHERE settlement_id = p_settlement_id
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED'
    AND status = 'PENDING_CONFIRMATION';

  v_result := jsonb_build_object(
    'settlement_id', p_settlement_id,
    'group_id', v_group_id,
    'status', 'CONFIRMED',
    'amount_paise', v_settlement.amount_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, p_settlement_id, 'CONFIRMED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. public.rpc_reject_payment(uuid, text, text)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reject_payment(
  p_settlement_id uuid,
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
  v_canonical jsonb;
  v_hash text;
  v_claim_id uuid;
  v_committed boolean;
  v_cached jsonb;
  v_group_id uuid;
  v_caller record;
  v_ride_ids uuid[];
  v_settlement record;
  v_payer_user_id uuid;
  v_result jsonb;
BEGIN
  v_user_id := private.require_auth_uid();
  v_clean_note := NULLIF(btrim(p_note), '');

  IF p_settlement_id IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF v_clean_note IS NOT NULL AND char_length(v_clean_note) > 280 THEN
    RAISE EXCEPTION 'INVALID_NOTE' USING ERRCODE = 'P0400';
  END IF;

  -- Lock 1: Idempotency claim
  v_canonical := jsonb_build_object(
    'operation', 'rpc_reject_payment',
    'settlement_id', p_settlement_id,
    'note', v_clean_note
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(v_user_id, 'rpc_reject_payment', p_idempotency_key, v_hash) c;

  IF v_committed THEN
    RETURN v_cached;
  END IF;

  SELECT s.group_id
  INTO   v_group_id
  FROM   public.settlements s
  WHERE  s.id = p_settlement_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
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
    SELECT DISTINCT sa.ride_id
    FROM   public.settlement_allocations sa
    WHERE  sa.settlement_id = p_settlement_id
      AND  sa.group_id = v_group_id
    ORDER BY sa.ride_id ASC
  ) INTO v_ride_ids;

  -- Lock 4a: Referenced rides (asc id)
  IF array_length(v_ride_ids, 1) IS NOT NULL THEN
    PERFORM 1
    FROM   public.rides r
    WHERE  r.id = ANY(v_ride_ids)
      AND  r.group_id = v_group_id
    ORDER BY r.id::text ASC
    FOR UPDATE;
  END IF;

  -- Lock 4b: Settlement
  SELECT s.*
  INTO   v_settlement
  FROM   public.settlements s
  WHERE  s.id = p_settlement_id
    AND  s.group_id = v_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- Lock 5: Settlement allocations (asc id)
  PERFORM 1
  FROM   public.settlement_allocations sa
  WHERE  sa.settlement_id = p_settlement_id
    AND  sa.group_id = v_group_id
  ORDER BY sa.id::text ASC
  FOR UPDATE;

  -- Lock 6: Revalidate
  IF v_settlement.status <> 'PENDING' THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_PENDING' USING ERRCODE = 'P0409';
  END IF;

  IF v_caller.id <> v_settlement.recipient_member_id THEN
    RAISE EXCEPTION 'REJECTER_MUST_BE_RECIPIENT' USING ERRCODE = 'P0403';
  END IF;

  UPDATE public.settlements
  SET status = 'REJECTED',
      resolved_at = now(),
      confirmation_idempotency_key = 'claim:' || v_claim_id::text
  WHERE id = p_settlement_id;

  UPDATE public.settlement_allocations
  SET allocation_state = 'RELEASED',
      updated_at = now()
  WHERE settlement_id = p_settlement_id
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
    p_settlement_id,
    v_settlement.payer_member_id, v_settlement.payer_name_snapshot,
    v_settlement.recipient_member_id, v_settlement.recipient_name_snapshot,
    v_settlement.payer_member_id,
    v_settlement.amount_paise,
    v_settlement.payment_method,
    COALESCE(v_clean_note, v_settlement.note),
    'REJECTED',
    now()
  );

  UPDATE public.notifications
  SET status = 'REJECTED',
      resolved_at = now()
  WHERE settlement_id = p_settlement_id
    AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED'
    AND status = 'PENDING_CONFIRMATION';

  v_result := jsonb_build_object(
    'settlement_id', p_settlement_id,
    'group_id', v_group_id,
    'status', 'REJECTED',
    'amount_paise', v_settlement.amount_paise
  );

  PERFORM private.complete_idempotency(v_claim_id, p_settlement_id, 'REJECTED', v_result);
  RETURN v_result;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. public.rpc_cancel_ride(uuid, text)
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

      UPDATE public.notifications
      SET status = 'REJECTED',
          resolved_at = now()
      WHERE settlement_id = v_settlement.id
        AND notification_type = 'PAYMENT_CONFIRMATION_REQUESTED'
        AND status = 'PENDING_CONFIRMATION';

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
-- 4. Preserve explicit execution privileges on replaced RPCs
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rpc_confirm_payment(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_reject_payment(uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_cancel_ride(uuid, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.rpc_confirm_payment(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reject_payment(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_cancel_ride(uuid, text) TO authenticated;
