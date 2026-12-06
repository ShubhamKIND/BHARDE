-- ============================================================================
-- BHARDE. V1 — Private Persistent Group Chat (Forward-Only Migration)
-- ============================================================================
-- Scope:
--   1. Creates public.group_messages with composite membership FK integrity
--      referencing public.group_members(id, group_id, user_id).
--   2. Adds keyset pagination index (group_id, created_at DESC, id DESC) and
--      scoped partial unique index on (group_id, sender_user_id, client_nonce).
--   3. Places trigger functions in private schema with REVOKE ALL from
--      PUBLIC, anon, authenticated (PostgreSQL checks EXECUTE at CREATE TRIGGER
--      time, not at DML runtime). Uses SECURITY INVOKER — no new SECURITY
--      DEFINER functions are introduced.
--   4. Enforces V1 immutability for ordinary application roles via REVOKE ALL,
--      minimal SELECT + column-scoped INSERT grants, default-deny RLS for
--      UPDATE/DELETE, and BEFORE UPDATE/DELETE/TRUNCATE triggers.
--   5. Publishes public.group_messages to supabase_realtime (RLS-enforced).
--
-- Financial Isolation Guarantee:
--   Does NOT modify rides, ride_shares, settlements, settlement_allocations,
--   refunds, refund_allocations, ledger_entries, notifications, or any RPCs.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. public.group_messages
-- ----------------------------------------------------------------------------
CREATE TABLE public.group_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  sender_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  sender_member_id uuid NOT NULL,
  sender_name_snapshot text NOT NULL
    CHECK (char_length(btrim(sender_name_snapshot)) BETWEEN 1 AND 80),
  body text NOT NULL
    CHECK (
      char_length(body) BETWEEN 1 AND 2000
      AND body = btrim(body, E' \t\r\n')
    ),
  client_nonce uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_group_messages_sender_member
    FOREIGN KEY (sender_member_id, group_id, sender_user_id)
    REFERENCES public.group_members(id, group_id, user_id)
    ON DELETE RESTRICT
);

COMMENT ON TABLE public.group_messages IS
  'Immutable V1 private group chat messages. Independent of financial ledger and notifications.';

-- ----------------------------------------------------------------------------
-- 2. Indexes (cursor pagination & idempotent client retries)
-- ----------------------------------------------------------------------------
CREATE INDEX idx_group_messages_group_created_id
  ON public.group_messages (group_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX uq_group_messages_group_sender_nonce
  ON public.group_messages (group_id, sender_user_id, client_nonce)
  WHERE client_nonce IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Authoritative sender identity & body normalization trigger (private)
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

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.derive_group_message_sender()
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION private.derive_group_message_sender() IS
  'SECURITY INVOKER BEFORE INSERT trigger for public.group_messages. Derives active sender identity, member ID, display name snapshot, server timestamp, and trimmed body.';

CREATE TRIGGER trg_group_messages_derive_sender
  BEFORE INSERT ON public.group_messages
  FOR EACH ROW
  EXECUTE FUNCTION private.derive_group_message_sender();

-- ----------------------------------------------------------------------------
-- 4. V1 immutability lock trigger (private)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.prevent_group_message_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'group_messages is immutable in V1: % operations are forbidden.', TG_OP
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION private.prevent_group_message_mutation()
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION private.prevent_group_message_mutation() IS
  'Blocks UPDATE, DELETE, and TRUNCATE on public.group_messages for trigger-enforced sessions in V1 (privileged DB owners/superusers remain trusted operators).';

CREATE TRIGGER trg_group_messages_immutable
  BEFORE UPDATE OR DELETE ON public.group_messages
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_group_message_mutation();

CREATE TRIGGER trg_group_messages_no_truncate
  BEFORE TRUNCATE ON public.group_messages
  FOR EACH STATEMENT
  EXECUTE FUNCTION private.prevent_group_message_mutation();

-- ----------------------------------------------------------------------------
-- 5. Least-privilege grants & Row Level Security
-- ----------------------------------------------------------------------------
ALTER TABLE public.group_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.group_messages FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.group_messages TO authenticated;
GRANT INSERT (group_id, body, client_nonce) ON TABLE public.group_messages TO authenticated;

CREATE POLICY group_messages_select_active_member
  ON public.group_messages FOR SELECT
  TO authenticated
  USING (private.is_active_group_member(group_id));

CREATE POLICY group_messages_insert_active_member
  ON public.group_messages FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND sender_user_id = auth.uid()
    AND private.is_active_group_member(group_id)
    AND EXISTS (
      SELECT 1
      FROM public.group_members gm
      WHERE gm.id = sender_member_id
        AND gm.group_id = group_messages.group_id
        AND gm.user_id = auth.uid()
        AND gm.left_at IS NULL
    )
  );

-- ----------------------------------------------------------------------------
-- 6. Supabase Realtime publication (authorization enforced by SELECT RLS)
-- ----------------------------------------------------------------------------
ALTER PUBLICATION supabase_realtime ADD TABLE public.group_messages;
