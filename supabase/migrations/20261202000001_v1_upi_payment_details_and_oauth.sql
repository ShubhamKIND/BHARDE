-- ============================================================================
-- BHARDE. V1 — UPI Payment Details, Private QR Storage, Historical Settlement
--              Snapshots & Google OAuth Signup Support (Forward-Only)
-- ============================================================================
-- 1. Updates public.hook_before_user_created to permit both 'google' and 'phone'
--    for new account registration (removing mandatory mobile dependency).
-- 2. Adds private.shares_active_group_with(uuid, uuid) & private.try_parse_uuid(text)
--    for zero-leak co-member access control without exposing public.profiles.phone.
-- 3. Creates public.user_payment_details (1:1 with profiles) with strict RLS:
--    - Owner can SELECT / INSERT / UPDATE / DELETE own payment details.
--    - Active co-members in at least one shared active group can SELECT.
-- 4. Creates private Storage bucket 'upi-qr-codes' (2 MiB, PNG/JPG/JPEG) and
--    owner/co-member storage.objects RLS policies.
-- 5. Adds immutable historical destination snapshots to public.settlements:
--    - recipient_upi_id_snapshot
--    - recipient_qr_path_snapshot
-- 6. Replaces public.rpc_report_payment cleanly (dropping 7-arg signature to avoid
--    overload ambiguity) with optional 8th parameter p_recipient_upi_id DEFAULT NULL
--    so MANUAL_UPI settlements persist immutable destination snapshots at report time.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Before User Created Auth Hook (allow Google OAuth + optional Phone OTP)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hook_before_user_created(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text;
BEGIN
  IF event IS NOT NULL AND pg_catalog.jsonb_typeof(event) = 'object' THEN
    v_provider := pg_catalog.lower(pg_catalog.btrim(event->'user'->'app_metadata'->>'provider'));
  END IF;

  IF v_provider IN ('phone', 'google') THEN
    RETURN '{}'::jsonb;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'error',
    pg_catalog.jsonb_build_object(
      'http_code', 403,
      'message', 'New account registration is only permitted via Google or phone OTP.'
    )
  );
END;
$$;

COMMENT ON FUNCTION public.hook_before_user_created(jsonb) IS
  'Before User Created Auth Hook: permits Google OAuth and phone OTP signups and rejects all other providers with HTTP 403.';

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
REVOKE ALL ON FUNCTION public.hook_before_user_created(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hook_before_user_created(jsonb) TO supabase_auth_admin;

-- ----------------------------------------------------------------------------
-- 2. Private co-member authorization & path helpers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.shares_active_group_with(
  p_viewer_user_id uuid,
  p_owner_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_viewer_user_id IS NOT NULL
    AND p_owner_user_id IS NOT NULL
    AND (
      p_viewer_user_id = p_owner_user_id
      OR EXISTS (
        SELECT 1
        FROM public.group_members gm_viewer
        JOIN public.group_members gm_owner
          ON gm_owner.group_id = gm_viewer.group_id
        WHERE gm_viewer.user_id = p_viewer_user_id
          AND gm_viewer.left_at IS NULL
          AND gm_owner.user_id = p_owner_user_id
          AND gm_owner.left_at IS NULL
      )
    );
$$;

CREATE OR REPLACE FUNCTION private.try_parse_uuid(p_text text)
RETURNS uuid
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_text IS NULL OR pg_catalog.btrim(p_text) = '' THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.btrim(p_text)::uuid;
EXCEPTION
  WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.shares_active_group_with(uuid, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.try_parse_uuid(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.shares_active_group_with(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.try_parse_uuid(text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. public.user_payment_details (separate from profiles to keep profiles.phone private)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_payment_details (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE RESTRICT,
  upi_id text,
  upi_qr_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_payment_details_upi_id_format CHECK (
    upi_id IS NULL OR (
      char_length(upi_id) BETWEEN 5 AND 100
      AND upi_id ~ '^[a-z0-9._-]{2,64}@[a-z0-9-]{2,35}$'
      AND upi_id !~ '\.\.'
      AND upi_id !~ '^\.'
      AND upi_id !~ '\.@'
    )
  ),
  CONSTRAINT chk_user_payment_details_qr_path_format CHECK (
    upi_qr_path IS NULL OR (
      char_length(upi_qr_path) BETWEEN 5 AND 255
      AND upi_qr_path ~ '^[0-9a-f-]+/[a-zA-Z0-9._-]+\.(png|jpg|jpeg)$'
      AND position('..' in upi_qr_path) = 0
    )
  )
);

COMMENT ON TABLE public.user_payment_details IS
  'Optional UPI ID and private QR object path per user. Readable by active co-members without exposing profiles.phone.';

CREATE OR REPLACE FUNCTION public.normalize_user_payment_details()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.upi_id IS NOT NULL THEN
    NEW.upi_id := NULLIF(lower(btrim(NEW.upi_id)), '');
  END IF;
  IF NEW.upi_qr_path IS NOT NULL THEN
    NEW.upi_qr_path := NULLIF(btrim(NEW.upi_qr_path), '');
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_payment_details_normalize ON public.user_payment_details;
CREATE TRIGGER trg_user_payment_details_normalize
  BEFORE INSERT OR UPDATE ON public.user_payment_details
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_user_payment_details();

ALTER TABLE public.user_payment_details ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_payment_details FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_payment_details TO authenticated;

DROP POLICY IF EXISTS user_payment_details_select_self_or_comember ON public.user_payment_details;
CREATE POLICY user_payment_details_select_self_or_comember
  ON public.user_payment_details FOR SELECT
  TO authenticated
  USING (private.shares_active_group_with(auth.uid(), user_id));

DROP POLICY IF EXISTS user_payment_details_insert_self ON public.user_payment_details;
CREATE POLICY user_payment_details_insert_self
  ON public.user_payment_details FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS user_payment_details_update_self ON public.user_payment_details;
CREATE POLICY user_payment_details_update_self
  ON public.user_payment_details FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS user_payment_details_delete_self ON public.user_payment_details;
CREATE POLICY user_payment_details_delete_self
  ON public.user_payment_details FOR DELETE
  TO authenticated
  USING (user_id = auth.uid());

-- ----------------------------------------------------------------------------
-- 4. Private Storage Bucket 'upi-qr-codes' and RLS policies
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'upi-qr-codes',
  'upi-qr-codes',
  false,
  2097152,
  ARRAY['image/png', 'image/jpeg', 'image/jpg']
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 2097152,
    allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/jpg'];

DROP POLICY IF EXISTS upi_qr_select_self_or_comember ON storage.objects;
CREATE POLICY upi_qr_select_self_or_comember
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'upi-qr-codes'
    AND private.shares_active_group_with(
      auth.uid(),
      private.try_parse_uuid((storage.foldername(name))[1])
    )
  );

DROP POLICY IF EXISTS upi_qr_insert_self ON storage.objects;
CREATE POLICY upi_qr_insert_self
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'upi-qr-codes'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS upi_qr_update_self ON storage.objects;
CREATE POLICY upi_qr_update_self
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'upi-qr-codes'
    AND (storage.foldername(name))[1] = auth.uid()::text
  )
  WITH CHECK (
    bucket_id = 'upi-qr-codes'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS upi_qr_delete_self ON storage.objects;
CREATE POLICY upi_qr_delete_self
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'upi-qr-codes'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- ----------------------------------------------------------------------------
-- 5. Historical destination snapshots on public.settlements
-- ----------------------------------------------------------------------------
ALTER TABLE public.settlements
  ADD COLUMN IF NOT EXISTS recipient_upi_id_snapshot text NULL;

ALTER TABLE public.settlements
  ADD COLUMN IF NOT EXISTS recipient_qr_path_snapshot text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_settlements_recipient_upi_snapshot_len'
      AND conrelid = 'public.settlements'::regclass
  ) THEN
    ALTER TABLE public.settlements
      ADD CONSTRAINT chk_settlements_recipient_upi_snapshot_len
      CHECK (
        recipient_upi_id_snapshot IS NULL
        OR char_length(btrim(recipient_upi_id_snapshot)) BETWEEN 1 AND 100
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_settlements_recipient_qr_snapshot_len'
      AND conrelid = 'public.settlements'::regclass
  ) THEN
    ALTER TABLE public.settlements
      ADD CONSTRAINT chk_settlements_recipient_qr_snapshot_len
      CHECK (
        recipient_qr_path_snapshot IS NULL
        OR char_length(btrim(recipient_qr_path_snapshot)) BETWEEN 1 AND 255
      );
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Replace rpc_report_payment with immutable UPI destination snapshot capture
-- ----------------------------------------------------------------------------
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
  p_idempotency_key text DEFAULT NULL,
  p_recipient_upi_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_clean_note text;
  v_clean_upi_id text;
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
  v_clean_upi_id := NULLIF(lower(btrim(p_recipient_upi_id)), '');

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

  IF v_clean_upi_id IS NOT NULL THEN
    IF char_length(v_clean_upi_id) < 5
       OR char_length(v_clean_upi_id) > 100
       OR v_clean_upi_id !~ '^[a-z0-9._-]{2,64}@[a-z0-9-]{2,35}$'
       OR v_clean_upi_id ~ '\.\.'
       OR v_clean_upi_id ~ '^\.'
       OR v_clean_upi_id ~ '\.@' THEN
      RAISE EXCEPTION 'INVALID_UPI_ID' USING ERRCODE = 'P0400';
    END IF;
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

  -- Lock 1: Idempotency claim (preserve exact 7-arg payload hash when p_recipient_upi_id is NULL)
  v_canonical := jsonb_build_object(
    'operation', 'rpc_report_payment',
    'group_id', p_group_id,
    'recipient_member_id', p_recipient_member_id,
    'amount_paise', p_amount_paise,
    'payment_method', p_payment_method,
    'note', v_clean_note,
    'allocations', v_sorted_allocs
  );
  IF v_clean_upi_id IS NOT NULL THEN
    v_canonical := v_canonical || jsonb_build_object('recipient_upi_id', v_clean_upi_id);
  END IF;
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

  -- Snapshot receiver UPI destination at payment report time (immutable on settlement)
  IF p_payment_method = 'MANUAL_UPI' THEN
    SELECT upd.upi_id, upd.upi_qr_path
    INTO   v_recipient_payment_details
    FROM   public.user_payment_details upd
    WHERE  upd.user_id = v_recipient.user_id;

    v_upi_snapshot := COALESCE(v_clean_upi_id, v_recipient_payment_details.upi_id);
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
    v_caller.id, v_caller_name,
    p_recipient_member_id, v_recipient_name,
    p_recipient_member_id,
    p_amount_paise, p_payment_method, v_clean_note, 'PENDING_CONFIRMATION'
  );

  v_result := jsonb_build_object(
    'settlement_id', v_settlement_id,
    'group_id', p_group_id,
    'status', 'PENDING',
    'amount_paise', p_amount_paise,
    'recipient_upi_id_snapshot', v_upi_snapshot,
    'recipient_qr_path_snapshot', v_qr_snapshot
  );

  PERFORM private.complete_idempotency(v_claim_id, v_settlement_id, 'PENDING', v_result);
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_report_payment(
  uuid, uuid, bigint, text, jsonb, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.rpc_report_payment(
  uuid, uuid, bigint, text, jsonb, text, text, text
) TO authenticated;
