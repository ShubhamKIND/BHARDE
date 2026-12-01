-- ============================================================================
-- BHARDE. Phase 5.5.1 — Group Invite RPCs (Forward-Only)
-- ============================================================================
-- Scope:
--   1. rpc_create_group_invite:
--      - Admin authorization with group-lock & member-lock consistency.
--      - Cryptographically secure 128-bit hex invite code.
--      - Stores ONLY SHA-256 hash in public.group_invites (no plaintext at rest).
--      - Idempotency claim with canonical parameter hash.
--      - Excludes plaintext from stored idempotency payload (one-time return).
--      - Re-verifies admin authorization on idempotent replay.
--   2. rpc_revoke_group_invite:
--      - Admin authorization before invite inspection.
--      - Group-lock, member-lock, invite-lock consistency.
--      - Cross-group invite protection (group_id binding).
--      - Monotonic idempotency.
--      - Re-verifies admin authorization on idempotent replay.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. rpc_create_group_invite
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_create_group_invite(
  p_group_id         uuid,
  p_idempotency_key  text,
  p_expires_in_hours integer DEFAULT 72,
  p_max_uses         integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id       uuid;
  v_clean_key     text;
  v_canonical     jsonb;
  v_hash          text;
  v_claim_id      uuid;
  v_committed     boolean;
  v_cached        jsonb;
  v_caller        record;
  v_expires_at    timestamptz;
  v_invite_code   text;
  v_code_hash     text;
  v_invite_id     uuid;
  v_result_stored jsonb;
  v_result_full   jsonb;
BEGIN
  -- 1. Auth guard
  v_user_id := private.require_auth_uid();

  -- 2. Fast-fail validation
  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'GROUP_ID_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key ~ '^[[:space:]]+$' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key ~ '[\r\n\t\f\v\u0085\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = 'P0400';
  END IF;

  v_clean_key := btrim(p_idempotency_key, ' ');

  IF char_length(v_clean_key) = 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF char_length(v_clean_key) > 128 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_TOO_LONG' USING ERRCODE = 'P0400';
  END IF;

  IF p_expires_in_hours IS NOT NULL
     AND (p_expires_in_hours <= 0 OR p_expires_in_hours > 8760) THEN
    RAISE EXCEPTION 'INVALID_EXPIRES_IN_HOURS' USING ERRCODE = 'P0400';
  END IF;

  IF p_max_uses IS NOT NULL
     AND (p_max_uses <= 0 OR p_max_uses > 1000) THEN
    RAISE EXCEPTION 'INVALID_MAX_USES' USING ERRCODE = 'P0400';
  END IF;

  -- 3. Idempotency claim with canonical hash
  v_canonical := jsonb_build_object(
    'operation',        'rpc_create_group_invite',
    'group_id',         p_group_id,
    'expires_in_hours', p_expires_in_hours,
    'max_uses',         p_max_uses
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(
    v_user_id, 'rpc_create_group_invite', v_clean_key, v_hash
  ) c;

  -- 4. Replay path: re-verify admin authorization under lock
  IF v_committed THEN
    PERFORM private.acquire_group_lock(p_group_id);

    SELECT gm.*
    INTO   v_caller
    FROM   public.group_members gm
    WHERE  gm.group_id = p_group_id
      AND  gm.user_id  = v_user_id
      AND  gm.left_at  IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
    END IF;

    PERFORM private.assert_group_admin(p_group_id, v_caller.id);

    RETURN v_cached || jsonb_build_object('status', 'ALREADY_CREATED');
  END IF;

  -- 5. Advisory group lock
  PERFORM private.acquire_group_lock(p_group_id);

  -- 6. Lock caller membership row and assert ADMIN
  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id  = v_user_id
    AND  gm.left_at  IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  PERFORM private.assert_group_admin(p_group_id, v_caller.id);

  -- 7. Compute expiry timestamp
  v_expires_at := CASE
    WHEN p_expires_in_hours IS NOT NULL
    THEN now() + (p_expires_in_hours || ' hours')::interval
    ELSE NULL
  END;

  -- 8. Generate 128-bit hex invite code and its SHA-256 hash
  v_invite_code := encode(gen_random_bytes(16), 'hex');
  v_code_hash   := encode(digest(v_invite_code, 'sha256'), 'hex');

  -- 9. Insert into group_invites (hash only; plaintext never persisted)
  INSERT INTO public.group_invites (
    group_id,
    invite_code_hash,
    created_by_member_id,
    expires_at,
    max_uses
  ) VALUES (
    p_group_id,
    v_code_hash,
    v_caller.id,
    v_expires_at,
    p_max_uses
  )
  RETURNING id INTO v_invite_id;

  -- 10. Build payloads: stored payload excludes plaintext; full response includes it once
  v_result_stored := jsonb_build_object(
    'invite_id',  v_invite_id,
    'group_id',   p_group_id,
    'expires_at', v_expires_at,
    'max_uses',   p_max_uses,
    'status',     'CREATED'
  );

  v_result_full := v_result_stored || jsonb_build_object(
    'invite_code', v_invite_code
  );

  -- 11. Complete idempotency with stored payload (never contains plaintext code)
  PERFORM private.complete_idempotency(
    v_claim_id,
    v_invite_id,
    'CREATED',
    v_result_stored
  );

  RETURN v_result_full;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_create_group_invite(uuid, text, integer, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_group_invite(uuid, text, integer, integer)
  TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. rpc_revoke_group_invite
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_revoke_group_invite(
  p_group_id        uuid,
  p_invite_id       uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_user_id    uuid;
  v_clean_key  text;
  v_canonical  jsonb;
  v_hash       text;
  v_claim_id   uuid;
  v_committed  boolean;
  v_cached     jsonb;
  v_caller     record;
  v_invite     record;
  v_result     jsonb;
BEGIN
  -- 1. Auth guard
  v_user_id := private.require_auth_uid();

  -- 2. Fast-fail validation
  IF p_group_id IS NULL OR p_invite_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key ~ '^[[:space:]]+$' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF p_idempotency_key ~ '[\r\n\t\f\v\u0085\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING ERRCODE = 'P0400';
  END IF;

  v_clean_key := btrim(p_idempotency_key, ' ');

  IF char_length(v_clean_key) = 0 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P0400';
  END IF;

  IF char_length(v_clean_key) > 128 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_TOO_LONG' USING ERRCODE = 'P0400';
  END IF;

  -- 3. Idempotency claim
  v_canonical := jsonb_build_object(
    'operation',  'rpc_revoke_group_invite',
    'group_id',   p_group_id,
    'invite_id',  p_invite_id
  );
  v_hash := encode(digest(v_canonical::text, 'sha256'), 'hex');

  SELECT c.claim_id, c.already_committed, c.result_payload
  INTO   v_claim_id, v_committed, v_cached
  FROM   private.claim_idempotency(
    v_user_id, 'rpc_revoke_group_invite', v_clean_key, v_hash
  ) c;

  -- 4. Replay path: re-verify admin authorization under lock
  IF v_committed THEN
    PERFORM private.acquire_group_lock(p_group_id);

    SELECT gm.*
    INTO   v_caller
    FROM   public.group_members gm
    WHERE  gm.group_id = p_group_id
      AND  gm.user_id  = v_user_id
      AND  gm.left_at  IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
    END IF;

    PERFORM private.assert_group_admin(p_group_id, v_caller.id);

    RETURN v_cached || jsonb_build_object('status', 'ALREADY_REVOKED');
  END IF;

  -- 5. Advisory group lock
  PERFORM private.acquire_group_lock(p_group_id);

  -- 6. Lock caller membership and assert ADMIN before invite lookup
  SELECT gm.*
  INTO   v_caller
  FROM   public.group_members gm
  WHERE  gm.group_id = p_group_id
    AND  gm.user_id  = v_user_id
    AND  gm.left_at  IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_GROUP_MEMBER' USING ERRCODE = 'P0403';
  END IF;

  PERFORM private.assert_group_admin(p_group_id, v_caller.id);

  -- 7. Lock invite row with cross-group protection
  SELECT gi.*
  INTO   v_invite
  FROM   public.group_invites gi
  WHERE  gi.id       = p_invite_id
    AND  gi.group_id = p_group_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVITE_NOT_FOUND' USING ERRCODE = 'P0404';
  END IF;

  -- 8. Monotonic revocation: update only if currently active
  IF v_invite.revoked_at IS NULL THEN
    UPDATE public.group_invites
    SET    revoked_at = now()
    WHERE  id = v_invite.id;
  END IF;

  v_result := jsonb_build_object(
    'invite_id', p_invite_id,
    'group_id',  p_group_id,
    'status',    'REVOKED'
  );

  PERFORM private.complete_idempotency(v_claim_id, p_invite_id, 'REVOKED', v_result);
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_revoke_group_invite(uuid, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_revoke_group_invite(uuid, uuid, text)
  TO authenticated;
