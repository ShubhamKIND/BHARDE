-- ============================================================================
-- BHARDE. Phase 5.2 — Core PostgreSQL Schema, Constraints, Indexes & Ledger Lock
-- ============================================================================
-- Scope: Schema, referential integrity, composite cross-group FKs, integer-paise
--        constraints, append-only ledger trigger, and indexes.
--        NO financial transaction RPCs are created in this migration (Phase 5.3).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. profiles (1:1 with auth.users)
-- ----------------------------------------------------------------------------
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 80),
  phone text UNIQUE,
  avatar_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.profiles IS
  'Authenticated user profile mapped 1:1 to auth.users.id. Phone is private and must never be exposed to other group members.';

-- ----------------------------------------------------------------------------
-- 2. groups
-- ----------------------------------------------------------------------------
CREATE TABLE public.groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 80),
  description text CHECK (description IS NULL OR char_length(description) <= 280),
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.groups IS
  'Shared rickshaw fare groups. Plaintext invite codes are never stored here.';

-- ----------------------------------------------------------------------------
-- 3. group_members (decouples auth.users from group-scoped member identities)
-- ----------------------------------------------------------------------------
CREATE TABLE public.group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 80),
  display_name_override text CHECK (
    display_name_override IS NULL OR char_length(btrim(display_name_override)) BETWEEN 1 AND 80
  ),
  role text NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('ADMIN', 'MEMBER')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  CONSTRAINT uq_group_members_id_group UNIQUE (id, group_id),
  CONSTRAINT chk_group_members_left_after_join CHECK (left_at IS NULL OR left_at >= joined_at)
);

-- At most one active membership per (group_id, user_id); preserves departed history.
CREATE UNIQUE INDEX uq_group_members_active_user
  ON public.group_members (group_id, user_id)
  WHERE left_at IS NULL;

-- Fast lookup of active groups for a user.
CREATE INDEX idx_group_members_user_active
  ON public.group_members (user_id, group_id)
  WHERE left_at IS NULL;

COMMENT ON TABLE public.group_members IS
  'Group-scoped member identity. Supports multiple groups per user, optional per-group display name overrides, duplicate names, and non-destructive departure.';

-- ----------------------------------------------------------------------------
-- 4. group_invites (hashed invite codes; never exposed on normal group SELECT)
-- ----------------------------------------------------------------------------
CREATE TABLE public.group_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  invite_code_hash text NOT NULL UNIQUE,
  created_by_member_id uuid NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  max_uses integer CHECK (max_uses IS NULL OR max_uses > 0),
  use_count integer NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_group_invites_creator_member
    FOREIGN KEY (created_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_group_invites_use_bound CHECK (max_uses IS NULL OR use_count <= max_uses)
);

CREATE INDEX idx_group_invites_active_group
  ON public.group_invites (group_id)
  WHERE revoked_at IS NULL;

COMMENT ON TABLE public.group_invites IS
  'Stores SHA-256/bcrypt hashed group invite codes. Future join RPC hashes user input and validates expiry, revocation, and use_count.';

-- ----------------------------------------------------------------------------
-- 5. rides
-- ----------------------------------------------------------------------------
CREATE TABLE public.rides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  created_by_member_id uuid NOT NULL,
  paid_by_member_id uuid NOT NULL,
  paid_by_name_snapshot text NOT NULL CHECK (char_length(btrim(paid_by_name_snapshot)) >= 1),
  description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 200),
  ride_at timestamptz NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise > 0 AND total_paise <= 10000000000),
  split_type text NOT NULL CHECK (split_type IN ('equal', 'custom')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CANCELLED')),
  cancelled_at timestamptz,
  cancelled_by_member_id uuid,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_rides_id_group UNIQUE (id, group_id),
  CONSTRAINT fk_rides_creator_member
    FOREIGN KEY (created_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_rides_payer_member
    FOREIGN KEY (paid_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_rides_canceller_member
    FOREIGN KEY (cancelled_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_rides_cancellation_consistency CHECK (
    (status = 'ACTIVE' AND cancelled_at IS NULL AND cancelled_by_member_id IS NULL) OR
    (status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_by_member_id IS NOT NULL)
  )
);

CREATE INDEX idx_rides_group_ride_at
  ON public.rides (group_id, ride_at DESC);

COMMENT ON TABLE public.rides IS
  'Shared rickshaw ride records. Stores created_by_member_id separately from paid_by_member_id for cancellation authorization.';

-- ----------------------------------------------------------------------------
-- 6. ride_shares
-- ----------------------------------------------------------------------------
CREATE TABLE public.ride_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ride_id uuid NOT NULL,
  group_id uuid NOT NULL,
  member_id uuid NOT NULL,
  member_name_snapshot text NOT NULL CHECK (char_length(btrim(member_name_snapshot)) >= 1),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_ride_shares_ride_member UNIQUE (ride_id, member_id),
  CONSTRAINT fk_ride_shares_ride
    FOREIGN KEY (ride_id, group_id)
    REFERENCES public.rides(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_ride_shares_member
    FOREIGN KEY (member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT
);

CREATE INDEX idx_ride_shares_member_group
  ON public.ride_shares (member_id, group_id);

COMMENT ON TABLE public.ride_shares IS
  'Per-passenger fare shares in integer paise. Cross-row sum(amount_paise) = rides.total_paise is enforced atomically by the Phase 5.3 ride creation RPC.';

-- ----------------------------------------------------------------------------
-- 7. settlements
-- ----------------------------------------------------------------------------
CREATE TABLE public.settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  payer_member_id uuid NOT NULL,
  payer_name_snapshot text NOT NULL CHECK (char_length(btrim(payer_name_snapshot)) >= 1),
  recipient_member_id uuid NOT NULL,
  recipient_name_snapshot text NOT NULL CHECK (char_length(btrim(recipient_name_snapshot)) >= 1),
  reported_by_member_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
  payment_method text NOT NULL CHECK (payment_method IN ('CASH', 'MANUAL_UPI')),
  note text CHECK (note IS NULL OR char_length(note) <= 280),
  request_idempotency_key text NOT NULL UNIQUE,
  confirmation_idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT uq_settlements_id_group UNIQUE (id, group_id),
  CONSTRAINT uq_settlements_id_group_parties
    UNIQUE (id, group_id, payer_member_id, recipient_member_id),
  CONSTRAINT fk_settlements_payer
    FOREIGN KEY (payer_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_settlements_recipient
    FOREIGN KEY (recipient_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_settlements_reporter
    FOREIGN KEY (reported_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_settlements_distinct_parties CHECK (payer_member_id <> recipient_member_id),
  CONSTRAINT chk_settlements_reporter_is_payer CHECK (reported_by_member_id = payer_member_id),
  CONSTRAINT chk_settlements_distinct_idempotency_keys CHECK (
    request_idempotency_key <> confirmation_idempotency_key
  ),
  CONSTRAINT chk_settlements_resolution_consistency CHECK (
    (status = 'PENDING' AND resolved_at IS NULL) OR
    (status IN ('CONFIRMED', 'REJECTED') AND resolved_at IS NOT NULL)
  )
);

CREATE INDEX idx_settlements_group_status
  ON public.settlements (group_id, status, created_at DESC);

COMMENT ON TABLE public.settlements IS
  'Offline Cash and Manual UPI payment reports. PENDING reserves debt; only receiver-CONFIRMED settlements generate ledger entries.';

-- ----------------------------------------------------------------------------
-- 8. settlement_allocations
-- ----------------------------------------------------------------------------
CREATE TABLE public.settlement_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL,
  group_id uuid NOT NULL,
  ride_id uuid NOT NULL,
  debtor_member_id uuid NOT NULL,
  creditor_member_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  allocation_state text NOT NULL DEFAULT 'RESERVED'
    CHECK (allocation_state IN ('RESERVED', 'CONFIRMED', 'RELEASED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_settlement_allocations_key
    UNIQUE (settlement_id, ride_id, debtor_member_id, creditor_member_id),
  CONSTRAINT uq_settlement_allocations_full
    UNIQUE (settlement_id, ride_id, debtor_member_id, creditor_member_id, group_id),
  CONSTRAINT fk_settlement_allocations_settlement
    FOREIGN KEY (settlement_id, group_id, debtor_member_id, creditor_member_id)
    REFERENCES public.settlements(id, group_id, payer_member_id, recipient_member_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_settlement_allocations_ride
    FOREIGN KEY (ride_id, group_id)
    REFERENCES public.rides(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_settlement_allocations_distinct_parties
    CHECK (debtor_member_id <> creditor_member_id)
);

CREATE INDEX idx_settlement_allocations_debt_lookup
  ON public.settlement_allocations (ride_id, debtor_member_id, creditor_member_id, allocation_state);

COMMENT ON TABLE public.settlement_allocations IS
  'Ride-level debt allocations & pending reservations. Released allocations remain preserved as audit history.';

-- ----------------------------------------------------------------------------
-- 9. refunds (two-party confirmation linked to original confirmed settlement)
-- ----------------------------------------------------------------------------
CREATE TABLE public.refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  original_settlement_id uuid NOT NULL,
  refunding_member_id uuid NOT NULL,
  refunding_name_snapshot text NOT NULL CHECK (char_length(btrim(refunding_name_snapshot)) >= 1),
  receiving_member_id uuid NOT NULL,
  receiving_name_snapshot text NOT NULL CHECK (char_length(btrim(receiving_name_snapshot)) >= 1),
  reported_by_member_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
  note text CHECK (note IS NULL OR char_length(note) <= 280),
  request_idempotency_key text NOT NULL UNIQUE,
  confirmation_idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT uq_refunds_id_group UNIQUE (id, group_id),
  CONSTRAINT uq_refunds_id_group_parties
    UNIQUE (id, group_id, refunding_member_id, receiving_member_id),
  CONSTRAINT fk_refunds_original_settlement_parties
    FOREIGN KEY (original_settlement_id, group_id, receiving_member_id, refunding_member_id)
    REFERENCES public.settlements(id, group_id, payer_member_id, recipient_member_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_refunds_reporter
    FOREIGN KEY (reported_by_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_refunds_distinct_parties CHECK (refunding_member_id <> receiving_member_id),
  CONSTRAINT chk_refunds_reporter_is_sender CHECK (reported_by_member_id = refunding_member_id),
  CONSTRAINT chk_refunds_distinct_idempotency_keys CHECK (
    request_idempotency_key <> confirmation_idempotency_key
  ),
  CONSTRAINT chk_refunds_resolution_consistency CHECK (
    (status = 'PENDING' AND resolved_at IS NULL) OR
    (status IN ('CONFIRMED', 'REJECTED') AND resolved_at IS NOT NULL)
  )
);

CREATE INDEX idx_refunds_group_status
  ON public.refunds (group_id, status, created_at DESC);

COMMENT ON TABLE public.refunds IS
  'Two-party refund records tied to an original confirmed settlement. Refunding member reports sent; receiving member confirms receipt.';

-- ----------------------------------------------------------------------------
-- 10. refund_allocations
-- ----------------------------------------------------------------------------
CREATE TABLE public.refund_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL,
  settlement_id uuid NOT NULL,
  group_id uuid NOT NULL,
  ride_id uuid NOT NULL,
  debtor_member_id uuid NOT NULL,
  creditor_member_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  allocation_state text NOT NULL DEFAULT 'RESERVED'
    CHECK (allocation_state IN ('RESERVED', 'CONFIRMED', 'RELEASED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_refund_allocations_key
    UNIQUE (refund_id, settlement_id, ride_id, debtor_member_id, creditor_member_id),
  CONSTRAINT fk_refund_allocations_refund
    FOREIGN KEY (refund_id, group_id, creditor_member_id, debtor_member_id)
    REFERENCES public.refunds(id, group_id, refunding_member_id, receiving_member_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_refund_allocations_settlement_allocation
    FOREIGN KEY (settlement_id, ride_id, debtor_member_id, creditor_member_id, group_id)
    REFERENCES public.settlement_allocations(
      settlement_id, ride_id, debtor_member_id, creditor_member_id, group_id
    ) ON DELETE RESTRICT,
  CONSTRAINT fk_refund_allocations_ride
    FOREIGN KEY (ride_id, group_id)
    REFERENCES public.rides(id, group_id) ON DELETE RESTRICT
);

CREATE INDEX idx_refund_allocations_orig_alloc_lookup
  ON public.refund_allocations (
    settlement_id, ride_id, debtor_member_id, creditor_member_id, allocation_state
  );

COMMENT ON TABLE public.refund_allocations IS
  'Explicit refund allocations tied to an existing settlement_allocations row and cancelled ride.';

-- ----------------------------------------------------------------------------
-- 11. ledger_entries (STRICTLY APPEND-ONLY)
-- ----------------------------------------------------------------------------
CREATE TABLE public.ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id text NOT NULL CHECK (char_length(btrim(event_id)) >= 1),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (
    type IN ('RIDE_CHARGE', 'RIDE_REVERSAL', 'SETTLEMENT_CONFIRMED', 'SETTLEMENT_REFUNDED')
  ),
  from_member_id uuid NOT NULL,
  from_member_name_snapshot text NOT NULL CHECK (char_length(btrim(from_member_name_snapshot)) >= 1),
  to_member_id uuid NOT NULL,
  to_member_name_snapshot text NOT NULL CHECK (char_length(btrim(to_member_name_snapshot)) >= 1),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  ride_id uuid,
  settlement_id uuid,
  refund_id uuid,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_ledger_entries_from_member
    FOREIGN KEY (from_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_to_member
    FOREIGN KEY (to_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_ride
    FOREIGN KEY (ride_id, group_id)
    REFERENCES public.rides(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_settlement
    FOREIGN KEY (settlement_id, group_id)
    REFERENCES public.settlements(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_ledger_entries_refund
    FOREIGN KEY (refund_id, group_id)
    REFERENCES public.refunds(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_ledger_entries_no_self_debt CHECK (from_member_id <> to_member_id),
  CONSTRAINT chk_ledger_entries_source_reference CHECK (
    (type IN ('RIDE_CHARGE', 'RIDE_REVERSAL') AND ride_id IS NOT NULL AND settlement_id IS NULL AND refund_id IS NULL) OR
    (type = 'SETTLEMENT_CONFIRMED' AND settlement_id IS NOT NULL AND ride_id IS NULL AND refund_id IS NULL) OR
    (type = 'SETTLEMENT_REFUNDED' AND refund_id IS NOT NULL AND ride_id IS NULL AND settlement_id IS NULL)
  )
);

CREATE INDEX idx_ledger_entries_group_created
  ON public.ledger_entries (group_id, created_at ASC, id ASC);

CREATE OR REPLACE FUNCTION public.prevent_ledger_entry_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % operations are forbidden.', TG_OP;
END;
$$;

CREATE TRIGGER trg_ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_ledger_entry_mutation();

COMMENT ON TABLE public.ledger_entries IS
  'Immutable append-only double-entry ledger. Single source of truth for group balances. UPDATE and DELETE are blocked by trigger.';

-- ----------------------------------------------------------------------------
-- 12. notifications
-- ----------------------------------------------------------------------------
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  recipient_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  notification_type text NOT NULL CHECK (
    notification_type IN (
      'PAYMENT_CONFIRMATION_REQUESTED',
      'PAYMENT_CONFIRMED',
      'PAYMENT_REJECTED',
      'REFUND_CONFIRMATION_REQUESTED',
      'REFUND_CONFIRMED',
      'REFUND_REJECTED'
    )
  ),
  settlement_id uuid,
  refund_id uuid,
  payer_member_id uuid NOT NULL,
  payer_name_snapshot text NOT NULL CHECK (char_length(btrim(payer_name_snapshot)) >= 1),
  recipient_member_id uuid NOT NULL,
  recipient_name_snapshot text NOT NULL CHECK (char_length(btrim(recipient_name_snapshot)) >= 1),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 10000000000),
  payment_method text CHECK (payment_method IN ('CASH', 'MANUAL_UPI')),
  note text CHECK (note IS NULL OR char_length(note) <= 280),
  status text NOT NULL DEFAULT 'PENDING_CONFIRMATION'
    CHECK (status IN ('PENDING_CONFIRMATION', 'CONFIRMED', 'REJECTED')),
  is_read boolean NOT NULL DEFAULT false,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT fk_notifications_payer_member
    FOREIGN KEY (payer_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_notifications_recipient_member
    FOREIGN KEY (recipient_member_id, group_id)
    REFERENCES public.group_members(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_notifications_settlement
    FOREIGN KEY (settlement_id, group_id)
    REFERENCES public.settlements(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT fk_notifications_refund
    FOREIGN KEY (refund_id, group_id)
    REFERENCES public.refunds(id, group_id) ON DELETE RESTRICT,
  CONSTRAINT chk_notifications_source_reference CHECK (
    (notification_type LIKE 'PAYMENT_%' AND settlement_id IS NOT NULL AND refund_id IS NULL) OR
    (notification_type LIKE 'REFUND_%' AND refund_id IS NOT NULL AND settlement_id IS NULL)
  ),
  CONSTRAINT chk_notifications_read_consistency CHECK (
    (is_read = false AND read_at IS NULL) OR
    (is_read = true AND read_at IS NOT NULL)
  )
);

CREATE INDEX idx_notifications_recipient_unread_created
  ON public.notifications (recipient_user_id, is_read, created_at DESC);

COMMENT ON TABLE public.notifications IS
  'Informational in-app notifications for payments and refunds. Never directly modifies financial balances.';
