/**
 * BHARDE Phase 4 — Financial Domain Types
 *
 * All monetary amounts are integer paise. ₹120 = 12000 paise.
 * No floating-point arithmetic is used anywhere in financial calculations.
 *
 * These types form the immutable, append-only ledger that is the single
 * source of truth for all financial state in the application.
 */

// ---------------------------------------------------------------------------
// Ledger Entry (immutable, append-only)
// ---------------------------------------------------------------------------

export type LedgerEntryType =
  | 'RIDE_CHARGE'
  | 'RIDE_REVERSAL'
  | 'SETTLEMENT_CONFIRMED'
  | 'SETTLEMENT_REFUNDED';

/**
 * A single immutable ledger line.
 *
 * Direction semantics:
 *   RIDE_CHARGE:          from=passenger who owes,   to=ride payer (creditor)
 *   RIDE_REVERSAL:        from=original payer,       to=passenger (reversal of charge)
 *   SETTLEMENT_CONFIRMED: from=debtor who paid,      to=creditor who received
 *   SETTLEMENT_REFUNDED:  from=refund sender (orig creditor), to=refund recipient (orig debtor)
 *
 * Balance rule (same for all types):
 *   balance[from] decreases (moves negative / toward owing)
 *   balance[to]   increases (moves positive / toward being owed)
 *
 *   Exception for settlement/refund: the direction is reversed relative to charge.
 *   See computeGroupBalances for the precise sign convention.
 */
export interface LedgerEntry {
  readonly id: string;
  /** Groups all ledger lines emitted by one operation (e.g. all charges from one ride post). */
  readonly eventId: string;
  readonly groupId: string;
  readonly type: LedgerEntryType;
  readonly fromMemberId: string;
  readonly fromMemberNameSnapshot: string;
  readonly toMemberId: string;
  readonly toMemberNameSnapshot: string;
  /** Always a positive integer (paise). */
  readonly amountPaise: number;
  /** ID of the ride, settlement, or refund this entry references. */
  readonly referenceId: string;
  /** Prevents duplicate lines for the same logical operation. */
  readonly idempotencyKey: string;
  readonly createdAtIso: string;
}

// ---------------------------------------------------------------------------
// Ledger Ride
// ---------------------------------------------------------------------------

export type RideStatus = 'ACTIVE' | 'CANCELLED';

export interface LedgerRideShare {
  readonly memberId: string;
  readonly memberNameSnapshot: string;
  /** Positive integer paise. */
  readonly amountPaise: number;
}

/**
 * A ride record that stores member IDs (not display-name strings) so that
 * financial calculations remain stable even if names change.
 */
export interface LedgerRide {
  readonly id: string;
  readonly groupId: string;
  readonly description: string;
  readonly dateTimeIso: string;
  readonly dateTimeLabel: string;
  /** Total fare. Positive integer paise. */
  readonly totalPaise: number;
  readonly paidByMemberId: string;
  readonly paidByNameSnapshot: string;
  readonly createdByMemberId?: string;
  readonly splitType: 'equal' | 'custom';
  readonly shares: ReadonlyArray<LedgerRideShare>;
  readonly status: RideStatus;
  readonly cancelledAtIso?: string;
}

// ---------------------------------------------------------------------------
// Settlement Record
// ---------------------------------------------------------------------------

export type SettlementStatus = 'PENDING' | 'CONFIRMED' | 'REJECTED';

export type PaymentMethod = 'CASH' | 'MANUAL_UPI';

export type PaymentNotificationStatus =
  | 'PENDING_CONFIRMATION'
  | 'CONFIRMED'
  | 'REJECTED';

export type NotificationKind = 'PAYMENT' | 'REFUND';

export interface PaymentNotification {
  readonly id: string;
  readonly kind?: NotificationKind;
  readonly settlementId?: string;
  readonly refundId?: string;
  readonly notificationType?: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly payerMemberId: string;
  readonly payerNameSnapshot: string;
  readonly recipientMemberId: string;
  readonly recipientNameSnapshot: string;
  readonly amountPaise: number;
  readonly paymentMethod?: PaymentMethod;
  readonly note?: string;
  readonly status: PaymentNotificationStatus;
  readonly createdAtIso: string;
  readonly resolvedAtIso?: string;
}

/**
 * Maps a settlement payment to specific ride debts.
 * Both pending and confirmed settlements carry allocations.
 */
export interface SettlementAllocation {
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  /** Positive integer paise. */
  readonly amountPaise: number;
}

/**
 * A settlement (debt repayment) record.
 *
 * - PENDING settlements reserve their allocations but have ZERO effect on balances.
 * - Confirmation appends a SETTLEMENT_CONFIRMED ledger entry and moves the balance.
 * - Rejection releases reservations without affecting balances.
 * - Confirmation revalidates allocations at confirm time (against latest outstanding debt).
 */
export interface SettlementRecord {
  readonly id: string;
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly payerNameSnapshot: string;
  readonly recipientMemberId: string;
  readonly recipientNameSnapshot: string;
  /** Total settlement amount. Positive integer paise. */
  readonly amountPaise: number;
  readonly status: SettlementStatus;
  /** Ride-level debt allocations for this settlement. */
  readonly allocations: ReadonlyArray<SettlementAllocation>;
  /**
   * Reservations that hold available debt for PENDING settlements.
   * Released when the settlement is confirmed, rejected, or cancelled.
   */
  readonly reservedAllocations: ReadonlyArray<SettlementAllocation>;
  readonly createdAtIso: string;
  readonly resolvedAtIso?: string;
  /**
   * Prevents duplicate SETTLEMENT_CONFIRMED ledger entries.
   * Checked at confirmation time before appending.
   */
  readonly confirmationIdempotencyKey: string;
  readonly paymentMethod?: PaymentMethod;
  readonly note?: string;
  readonly reportedByMemberId?: string;
  readonly recipientUpiIdSnapshot?: string;
  readonly recipientQrPathSnapshot?: string;
}

// ---------------------------------------------------------------------------
// Refund Record
// ---------------------------------------------------------------------------

export type RefundStatus = 'PENDING' | 'CONFIRMED' | 'REJECTED';

/**
 * Maps a refund payment to specific confirmed settlements and rides.
 */
export interface RefundAllocation {
  readonly settlementId: string;
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  /** Positive integer paise. */
  readonly amountPaise: number;
}

/**
 * A refund record — issued when a confirmed settlement must be partially or
 * fully reversed (e.g. when a ride is cancelled after the debt was settled).
 *
 * - Pending refunds reserve their allocations (prevent double-refund).
 * - Confirmation appends a SETTLEMENT_REFUNDED ledger entry.
 */
export interface RefundRecord {
  readonly id: string;
  readonly groupId: string;
  readonly originalSettlementId?: string;
  readonly refundingMemberId: string;
  readonly refundingNameSnapshot: string;
  readonly receivingMemberId: string;
  readonly receivingNameSnapshot: string;
  /** Total refund amount. Positive integer paise. */
  readonly amountPaise: number;
  readonly status: RefundStatus;
  readonly allocations: ReadonlyArray<RefundAllocation>;
  readonly reservedAllocations: ReadonlyArray<RefundAllocation>;
  readonly createdAtIso: string;
  readonly resolvedAtIso?: string;
  readonly idempotencyKey: string;
  readonly note?: string;
  readonly reportedByMemberId?: string;
}

// ---------------------------------------------------------------------------
// Derived Views
// ---------------------------------------------------------------------------

/** Net balance for a single group member. Positive = owed money; Negative = owes money. */
export interface MemberBalance {
  readonly memberId: string;
  readonly displayName: string;
  /** Net paise. Positive = others owe this member. Negative = this member owes others. */
  readonly netPaise: number;
}

/** A suggested payment to settle group balances. */
export interface SmartSettlementSuggestion {
  readonly fromMemberId: string;
  readonly fromDisplayName: string;
  readonly toMemberId: string;
  readonly toDisplayName: string;
  /** Positive integer paise. */
  readonly amountPaise: number;
}

/** Per-ride debt detail for a single passenger. */
export interface RidePassengerDebt {
  readonly passengerId: string;
  readonly passengerNameSnapshot: string;
  /** Original share in paise from the ride record. */
  readonly originalSharePaise: number;
  /** Amount confirmed settled (via SETTLEMENT_CONFIRMED entries). */
  readonly confirmedPaidPaise: number;
  /** Amount refunded (via SETTLEMENT_REFUNDED entries). */
  readonly refundedPaise: number;
  /** Original - confirmedPaid + refunded (clamped to 0). */
  readonly remainingDebtPaise: number;
  /** Refunded amount that re-creates a debt on the original creditor. */
  readonly refundDuePaise: number;
}

/** A ride with the full debt history for each passenger. */
export interface RideHistoryItem {
  readonly ride: LedgerRide;
  readonly debts: ReadonlyArray<RidePassengerDebt>;
}

// ---------------------------------------------------------------------------
// Financial State
// ---------------------------------------------------------------------------

/**
 * The complete financial state for one group.
 * All reads derive from these four collections.
 */
export interface FinancialState {
  readonly groupId: string;
  readonly rides: ReadonlyArray<LedgerRide>;
  readonly settlements: ReadonlyArray<SettlementRecord>;
  readonly refunds: ReadonlyArray<RefundRecord>;
  readonly entries: ReadonlyArray<LedgerEntry>;
}

// ---------------------------------------------------------------------------
// Operation Result
// ---------------------------------------------------------------------------

/** Discriminated union for financial operation results. */
export type OperationResult<T> =
  | { readonly success: true; readonly value: T }
  | { readonly success: false; readonly error: string };

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export interface ReconciliationCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: string;
}

export interface ReconciliationReport {
  readonly groupId: string;
  readonly allPassed: boolean;
  readonly checks: ReadonlyArray<ReconciliationCheck>;
  readonly checkedAtIso: string;
}
