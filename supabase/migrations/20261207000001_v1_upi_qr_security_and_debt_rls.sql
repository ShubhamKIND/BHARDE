-- ============================================================================
-- BHARDE. V1 — Forward-Only UPI QR Security & Direct-Debt Access Tightening
-- ============================================================================
-- Prepared forward-only migration (DO NOT execute directly against production
-- without explicit review & approval).
--
-- Scope:
--   1. Replaces 2-arg private.shares_active_group_with(uuid, uuid) with 1-arg
--      auth.uid()-bound private.can_access_payment_details(p_owner_user_id uuid)
--      requiring BOTH active shared group membership AND an unpaid direct
--      ACTIVE ride debt owed by the viewer to p_owner_user_id.
--   2. Tightens SELECT RLS on public.user_payment_details and storage.objects
--      ('upi-qr-codes' bucket) so unrelated active co-members with zero debt
--      cannot read another member's UPI ID or QR code.
--   3. Enforces owner-prefix path integrity on public.user_payment_details
--      (split_part(upi_qr_path, '/', 1) = user_id::text).
--   4. Tightens INSERT/UPDATE RLS on storage.objects ('upi-qr-codes') to permit
--      only flat <auth.uid()>/<safe_name>.(png|jpg|jpeg) objects without traversal.
--   5. Re-affirms private bucket settings (public = false, 2 MiB max, PNG/JPEG).
-- ============================================================================

CREATE OR REPLACE FUNCTION private.can_access_payment_details(
  p_owner_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_owner_user_id IS NOT NULL
    AND (
      auth.uid() = p_owner_user_id
      OR EXISTS (
        SELECT 1
        FROM public.group_members gm_viewer
        JOIN public.group_members gm_owner
          ON gm_owner.group_id = gm_viewer.group_id
        JOIN public.rides r
          ON r.group_id = gm_viewer.group_id
         AND r.status = 'ACTIVE'
         AND r.paid_by_member_id = gm_owner.id
        JOIN public.ride_shares rs
          ON rs.group_id = r.group_id
         AND rs.ride_id = r.id
         AND rs.member_id = gm_viewer.id
        WHERE gm_viewer.user_id = auth.uid()
          AND gm_viewer.left_at IS NULL
          AND gm_owner.user_id = p_owner_user_id
          AND gm_owner.left_at IS NULL
          AND rs.amount_paise > COALESCE(
            (
              SELECT SUM(sa.amount_paise)
              FROM public.settlement_allocations sa
              WHERE sa.group_id = r.group_id
                AND sa.ride_id = r.id
                AND sa.debtor_member_id = gm_viewer.id
                AND sa.creditor_member_id = gm_owner.id
                AND sa.allocation_state IN ('RESERVED', 'CONFIRMED')
            ),
            0
          )
      )
    );
$$;

REVOKE ALL ON FUNCTION private.can_access_payment_details(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_access_payment_details(uuid) TO authenticated;

-- Update SELECT policies before dropping legacy helper
DROP POLICY IF EXISTS user_payment_details_select_self_or_comember ON public.user_payment_details;
DROP POLICY IF EXISTS user_payment_details_select_owner_or_eligible_payer ON public.user_payment_details;
CREATE POLICY user_payment_details_select_owner_or_eligible_payer
  ON public.user_payment_details FOR SELECT
  TO authenticated
  USING (private.can_access_payment_details(user_id));

DROP POLICY IF EXISTS upi_qr_select_self_or_comember ON storage.objects;
DROP POLICY IF EXISTS upi_qr_select_owner_or_eligible_payer ON storage.objects;
CREATE POLICY upi_qr_select_owner_or_eligible_payer
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'upi-qr-codes'
    AND private.can_access_payment_details(
      private.try_parse_uuid((storage.foldername(name))[1])
    )
  );

-- Enforce flat <auth.uid()>/<filename>.(png|jpg|jpeg) path structure on owner uploads/updates
DROP POLICY IF EXISTS upi_qr_insert_self ON storage.objects;
CREATE POLICY upi_qr_insert_self
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'upi-qr-codes'
    AND (storage.foldername(name))[1] = auth.uid()::text
    AND pg_catalog.array_length(storage.foldername(name), 1) = 1
    AND pg_catalog.lower(name) ~ '^[0-9a-f-]+/[a-z0-9._-]+\.(png|jpg|jpeg)$'
    AND pg_catalog.position('..' in name) = 0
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
    AND pg_catalog.array_length(storage.foldername(name), 1) = 1
    AND pg_catalog.lower(name) ~ '^[0-9a-f-]+/[a-z0-9._-]+\.(png|jpg|jpeg)$'
    AND pg_catalog.position('..' in name) = 0
  );

-- Enforce owner prefix match on user_payment_details.upi_qr_path
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_user_payment_details_qr_path_owner_prefix'
      AND conrelid = 'public.user_payment_details'::regclass
  ) THEN
    ALTER TABLE public.user_payment_details
      ADD CONSTRAINT chk_user_payment_details_qr_path_owner_prefix
      CHECK (
        upi_qr_path IS NULL
        OR pg_catalog.split_part(upi_qr_path, '/', 1) = user_id::text
      );
  END IF;
END;
$$;

-- Re-affirm private bucket limits (2 MiB, non-public, PNG/JPEG only)
UPDATE storage.buckets
SET public = false,
    file_size_limit = 2097152,
    allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/jpg']
WHERE id = 'upi-qr-codes';

-- Remove superseded overly permissive 2-arg helper
DROP FUNCTION IF EXISTS private.shares_active_group_with(uuid, uuid);
