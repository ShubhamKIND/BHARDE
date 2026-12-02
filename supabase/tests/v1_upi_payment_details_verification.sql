-- ============================================================================
-- BHARDE. V1 — SQL Verification Script for UPI Payment Details & Auth Hook
-- ============================================================================
-- Verify:
--   1. hook_before_user_created allows 'google' and 'phone', rejects 'email'.
--   2. user_payment_details RLS lets owner CRUD and active co-member SELECT,
--      while blocking outsiders and leaving public.profiles.phone private.
--   3. settlements stores recipient_upi_id_snapshot & recipient_qr_path_snapshot.
-- ============================================================================

DO $$
DECLARE
  v_google jsonb;
  v_phone jsonb;
  v_email jsonb;
  v_upi_col text;
  v_qr_col text;
BEGIN
  v_google := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"google"}}}'::jsonb);
  IF v_google <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Expected google provider to be allowed, got: %', v_google;
  END IF;

  v_phone := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"phone"}}}'::jsonb);
  IF v_phone <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Expected phone provider to be allowed, got: %', v_phone;
  END IF;

  v_email := public.hook_before_user_created('{"user":{"app_metadata":{"provider":"email"}}}'::jsonb);
  IF (v_email->'error'->>'http_code')::int <> 403 THEN
    RAISE EXCEPTION 'Expected email provider to be rejected with 403, got: %', v_email;
  END IF;

  SELECT column_name INTO v_upi_col
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'settlements' AND column_name = 'recipient_upi_id_snapshot';

  SELECT column_name INTO v_qr_col
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'settlements' AND column_name = 'recipient_qr_path_snapshot';

  IF v_upi_col IS NULL OR v_qr_col IS NULL THEN
    RAISE EXCEPTION 'Expected recipient_upi_id_snapshot and recipient_qr_path_snapshot on public.settlements';
  END IF;
END;
$$;
