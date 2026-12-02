/**
 * BHARDE Phase 4 — Coordinator
 *
 * High-level operations that keep FinancialState consistent.
 * These are the ONLY functions App.tsx should call to mutate financial state.
 *
 * Every function:
 * - Takes immutable input state.
 * - Returns OperationResult<T> (never throws for recoverable errors).
 * - Performs all validations before any state transition.
 * - Commits the entire new state atomically (no partial updates).
 */

import type { ActivityItem, GroupMember, GroupSummary } from '../data/mockData';
import type {
  FinancialState,
  LedgerEntry,
  LedgerRide,
  LedgerRideShare,
  OperationResult,
  PaymentMethod,
  PaymentNotification,
  RefundRecord,
  SettlementAllocation,
  SettlementRecord,
} from '../types/finance';
import type { CreateRidePayload } from './ride';
import {
  cancelRideWithReversal,
  computeAvailableRideDebts,
  confirmRefund,
  confirmSettlement,
  createPendingRefund,
  createPendingSettlement,
  postRideToLedger,
  rejectRefund,
  rejectSettlement,
  type CreatePendingRefundInput,
  type CreatePendingSettlementInput,
} from './ledger';
import { proposeOldestFirstAllocations } from './rideHistory';

// ---------------------------------------------------------------------------
// ID generation (coordinator-level)
// ---------------------------------------------------------------------------

let _coordinatorSeq = 0;

function coordId(prefix: string, nowIso: string): string {
  _coordinatorSeq = (_coordinatorSeq + 1) % 1_000_000;
  return `${prefix}-${nowIso.replace(/[^0-9]/g, '').slice(0, 14)}-${String(_coordinatorSeq).padStart(6, '0')}`;
}

// ---------------------------------------------------------------------------
// 1. applyRideOperation
// ---------------------------------------------------------------------------

interface RideOperationValue {
  readonly state: FinancialState;
  readonly ledgerRide: LedgerRide;
  readonly activity: ActivityItem;
}

/**
 * Creates a new LedgerRide from a CreateRidePayload, posts RIDE_CHARGE entries
 * to the ledger, and returns the updated FinancialState along with an
 * ActivityItem for the UI activity feed.
 */
export function applyRideOperation(
  payload: CreateRidePayload,
  currentState: FinancialState,
  groups: ReadonlyArray<GroupSummary>,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<RideOperationValue> {
  const group = groups.find((g) => g.id === payload.groupId);
  if (!group) {
    return { success: false, error: `Group ${payload.groupId} not found.` };
  }

  const groupMembers = members.filter((m) => m.groupId === payload.groupId);
  const payer = groupMembers.find((m) => m.id === payload.paidByMemberId);
  if (!payer) {
    return { success: false, error: `Payer ${payload.paidByMemberId} not found in group.` };
  }

  if (!Number.isSafeInteger(payload.totalPaise) || payload.totalPaise <= 0) {
    return { success: false, error: 'Total paise must be a positive safe integer.' };
  }

  if (payload.shares.length === 0) {
    return { success: false, error: 'At least one share is required.' };
  }

  let sharesSum = 0;
  const ledgerShares: LedgerRideShare[] = [];

  for (const share of payload.shares) {
    const member = groupMembers.find((m) => m.id === share.memberId);
    if (!member) {
      return {
        success: false,
        error: `Share member ${share.memberId} not found in group ${payload.groupId}.`,
      };
    }
    if (!Number.isSafeInteger(share.amountPaise) || share.amountPaise <= 0) {
      return {
        success: false,
        error: `Share for member ${share.memberId} has invalid paise: ${share.amountPaise}.`,
      };
    }
    sharesSum += share.amountPaise;
    ledgerShares.push(
      Object.freeze<LedgerRideShare>({
        memberId: share.memberId,
        memberNameSnapshot: member.name,
        amountPaise: share.amountPaise,
      }),
    );
  }

  if (sharesSum !== payload.totalPaise) {
    return {
      success: false,
      error: `Shares sum (${sharesSum}) does not equal totalPaise (${payload.totalPaise}).`,
    };
  }

  const rideId = coordId('ride', nowIso);

  const ledgerRide: LedgerRide = Object.freeze({
    id: rideId,
    groupId: payload.groupId,
    description: payload.description.trim() || 'Shared rickshaw ride',
    dateTimeIso: payload.dateTimeIso,
    dateTimeLabel: payload.dateTimeLabel,
    totalPaise: payload.totalPaise,
    paidByMemberId: payload.paidByMemberId,
    paidByNameSnapshot: payer.name,
    splitType: payload.splitType,
    shares: ledgerShares,
    status: 'ACTIVE' as const,
  });

  let newEntries: ReadonlyArray<LedgerEntry>;
  try {
    newEntries = postRideToLedger(ledgerRide, currentState.entries, nowIso);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Ledger posting failed.',
    };
  }

  const currentUserMember = groupMembers.find((m) => m.isCurrentUser === true);
  const isCurrentUserPayer = currentUserMember?.id === payer.id;

  const activity: ActivityItem = {
    id: coordId('act', nowIso),
    groupId: payload.groupId,
    type: 'Ride added',
    detail: ledgerRide.description,
    groupName: group.name,
    timestamp: payload.dateTimeLabel,
    amountInr: Math.trunc(payload.totalPaise / 100),
    amountPaise: payload.totalPaise,
    direction: isCurrentUserPayer ? 'receive' : 'give',
  };

  const nextState: FinancialState = {
    ...currentState,
    rides: [ledgerRide, ...currentState.rides],
    entries: newEntries,
  };

  return { success: true, value: { state: nextState, ledgerRide, activity } };
}

// ---------------------------------------------------------------------------
// 2. Settlement operations
// ---------------------------------------------------------------------------

export function applyCreatePendingSettlement(
  input: CreatePendingSettlementInput,
  currentState: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<{ readonly state: FinancialState; readonly settlement: SettlementRecord }> {
  const result = createPendingSettlement(input, currentState, members, nowIso);
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: result };
}

interface ConfirmSettlementValue {
  readonly state: FinancialState;
}

export function applyConfirmSettlement(
  settlementId: string,
  currentState: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<ConfirmSettlementValue> {
  const result = confirmSettlement(settlementId, currentState, members, nowIso);
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: { state: result } };
}

export function applyRejectSettlement(
  settlementId: string,
  currentState: FinancialState,
  nowIso: string = new Date().toISOString(),
  actorMemberId?: string,
): OperationResult<{ readonly state: FinancialState }> {
  const result = rejectSettlement(
    settlementId,
    currentState.settlements,
    nowIso,
    actorMemberId,
  );
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: { state: { ...currentState, settlements: result } } };
}

// ---------------------------------------------------------------------------
// 2b. Offline Payment Reporting & Two-Party Confirmation (Cash / Manual UPI)
// ---------------------------------------------------------------------------

export interface ReportOfflinePaymentInput {
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly paymentMethod: PaymentMethod;
  readonly note?: string;
  readonly allocations?: ReadonlyArray<SettlementAllocation>;
  readonly recipientUpiId?: string;
}

/**
 * Payer reports an offline Cash or Manual UPI payment.
 * Creates a PENDING SettlementRecord (reserving debt) and a PaymentNotification
 * for the receiver. Has ZERO effect on confirmed ledger entries or balances.
 */
export function applyReportOfflinePayment(
  input: ReportOfflinePaymentInput,
  currentState: FinancialState,
  groups: ReadonlyArray<GroupSummary>,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<{
  readonly state: FinancialState;
  readonly settlement: SettlementRecord;
  readonly notification: PaymentNotification;
}> {
  const group = groups.find((g) => g.id === input.groupId);
  if (!group) {
    return { success: false, error: `Group ${input.groupId} not found.` };
  }
  if (input.paymentMethod !== 'CASH' && input.paymentMethod !== 'MANUAL_UPI') {
    return { success: false, error: 'Unsupported payment method.' };
  }
  if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      success: false,
      error: 'Payment amount must be a positive safe integer in paise.',
    };
  }

  let allocations = input.allocations;
  if (!allocations) {
    const availableDebts = computeAvailableRideDebts(
      input.groupId,
      currentState.rides,
      currentState.settlements,
      currentState.entries,
    );
    const proposed = proposeOldestFirstAllocations(
      input.payerMemberId,
      input.recipientMemberId,
      input.amountPaise,
      availableDebts,
      currentState.rides,
    );
    if (!proposed || proposed.length === 0) {
      return {
        success: false,
        error: 'Payment amount exceeds available outstanding debt.',
      };
    }
    allocations = proposed;
  }

  const recipientUpiSnapshot =
    input.paymentMethod === 'MANUAL_UPI' ? input.recipientUpiId?.trim() || undefined : undefined;

  const created = createPendingSettlement(
    {
      groupId: input.groupId,
      payerMemberId: input.payerMemberId,
      recipientMemberId: input.recipientMemberId,
      amountPaise: input.amountPaise,
      allocations,
      paymentMethod: input.paymentMethod,
      note: input.note,
      reportedByMemberId: input.payerMemberId,
      recipientUpiIdSnapshot: recipientUpiSnapshot,
    },
    currentState,
    members,
    nowIso,
  );

  if (typeof created === 'string') {
    return { success: false, error: created };
  }

  const notification: PaymentNotification = Object.freeze({
    id: coordId('notif', nowIso),
    settlementId: created.settlement.id,
    groupId: group.id,
    groupName: group.name,
    payerMemberId: created.settlement.payerMemberId,
    payerNameSnapshot: created.settlement.payerNameSnapshot,
    recipientMemberId: created.settlement.recipientMemberId,
    recipientNameSnapshot: created.settlement.recipientNameSnapshot,
    amountPaise: created.settlement.amountPaise,
    paymentMethod: input.paymentMethod,
    ...(created.settlement.note ? { note: created.settlement.note } : {}),
    status: 'PENDING_CONFIRMATION' as const,
    createdAtIso: nowIso,
  });

  return {
    success: true,
    value: {
      state: created.state,
      settlement: created.settlement,
      notification,
    },
  };
}

/**
 * Receiver confirms receipt of an offline payment report.
 * Enforces receiver-only authorization, revalidates debt/reservation,
 * and appends SETTLEMENT_CONFIRMED idempotently.
 */
export function applyConfirmPaymentReport(
  settlementId: string,
  actorMemberId: string,
  currentState: FinancialState,
  groups: ReadonlyArray<GroupSummary>,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<{
  readonly state: FinancialState;
  readonly activity: ActivityItem | null;
}> {
  const existingSettlement = currentState.settlements.find(
    (s) => s.id === settlementId,
  );
  const wasAlreadyConfirmed = existingSettlement?.status === 'CONFIRMED';

  const result = confirmSettlement(
    settlementId,
    currentState,
    members,
    nowIso,
    actorMemberId,
  );
  if (typeof result === 'string') {
    return { success: false, error: result };
  }

  if (wasAlreadyConfirmed || !existingSettlement) {
    return { success: true, value: { state: result, activity: null } };
  }

  const group = groups.find((g) => g.id === existingSettlement.groupId);
  const groupMembers = members.filter(
    (m) => m.groupId === existingSettlement.groupId,
  );
  const currentUserId = groupMembers.find((m) => m.isCurrentUser)?.id;
  const isCurrentUserReceiver =
    currentUserId === existingSettlement.recipientMemberId;
  const methodLabel =
    existingSettlement.paymentMethod === 'MANUAL_UPI'
      ? 'Manual UPI'
      : existingSettlement.paymentMethod === 'CASH'
        ? 'Cash'
        : 'Payment';

  const activity: ActivityItem = {
    id: coordId('act', nowIso),
    groupId: existingSettlement.groupId,
    type: 'Payment confirmed',
    detail: `${existingSettlement.payerNameSnapshot} → ${existingSettlement.recipientNameSnapshot} (${methodLabel})`,
    groupName: group?.name ?? existingSettlement.groupId,
    timestamp: 'Just now',
    amountInr: Math.trunc(existingSettlement.amountPaise / 100),
    amountPaise: existingSettlement.amountPaise,
    direction: isCurrentUserReceiver ? 'receive' : 'give',
  };

  return { success: true, value: { state: result, activity } };
}

/**
 * Receiver rejects an offline payment report.
 * Enforces receiver-only authorization, releases reservation, and emits
 * an informational activity without touching ledger balances.
 */
export function applyRejectPaymentReport(
  settlementId: string,
  actorMemberId: string,
  currentState: FinancialState,
  groups: ReadonlyArray<GroupSummary>,
  nowIso: string = new Date().toISOString(),
): OperationResult<{
  readonly state: FinancialState;
  readonly activity: ActivityItem;
}> {
  const target = currentState.settlements.find((s) => s.id === settlementId);
  if (!target) {
    return { success: false, error: `Settlement ${settlementId} not found.` };
  }

  const result = rejectSettlement(
    settlementId,
    currentState.settlements,
    nowIso,
    actorMemberId,
  );
  if (typeof result === 'string') {
    return { success: false, error: result };
  }

  const group = groups.find((g) => g.id === target.groupId);
  const activity: ActivityItem = {
    id: coordId('act', nowIso),
    groupId: target.groupId,
    type: 'Settlement recorded',
    detail: `${target.recipientNameSnapshot} marked ${target.payerNameSnapshot}'s payment report as not received`,
    groupName: group?.name ?? target.groupId,
    timestamp: 'Just now',
    amountInr: Math.trunc(target.amountPaise / 100),
    amountPaise: target.amountPaise,
    direction: 'give',
  };

  return {
    success: true,
    value: {
      state: { ...currentState, settlements: result },
      activity,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. applyRideCancellation
// ---------------------------------------------------------------------------

export interface RefundObligation {
  readonly settlementId: string;
  readonly rideId: string;
  readonly refundingMemberId: string;
  readonly refundingNameSnapshot: string;
  readonly receivingMemberId: string;
  readonly receivingNameSnapshot: string;
  readonly amountPaise: number;
}

interface RideCancellationValue {
  readonly state: FinancialState;
  readonly autoRejectedSettlementIds: ReadonlyArray<string>;
  readonly autoRejectedRefundIds: ReadonlyArray<string>;
  readonly refundObligations: ReadonlyArray<RefundObligation>;
}

/**
 * Cancels a ride:
 * - Appends RIDE_REVERSAL entries.
 * - Automatically rejects any PENDING settlements referencing the cancelled ride.
 * - Preserves CONFIRMED settlements and historical allocations.
 * - Rejects any PENDING refunds whose allocations are invalid after state update.
 * - Calculates outstanding refund obligations arising from confirmed payments
 *   allocated to the cancelled ride (without auto-confirming any refund).
 */
export function applyRideCancellation(
  rideId: string,
  currentState: FinancialState,
  nowIso: string = new Date().toISOString(),
): OperationResult<RideCancellationValue> {
  const cancelResult = cancelRideWithReversal(
    rideId,
    currentState.rides,
    currentState.entries,
    nowIso,
  );

  if (typeof cancelResult === 'string') {
    return { success: false, error: cancelResult };
  }

  // Auto-reject pending settlements that allocated to this ride.
  const affectedSettlementIds = currentState.settlements
    .filter(
      (s) =>
        s.status === 'PENDING' &&
        s.reservedAllocations.some((a) => a.rideId === rideId),
    )
    .map((s) => s.id);

  let settlements: ReadonlyArray<SettlementRecord> = currentState.settlements;
  for (const sid of affectedSettlementIds) {
    const rejectResult = rejectSettlement(sid, settlements, nowIso);
    if (typeof rejectResult === 'string') {
      return { success: false, error: rejectResult };
    }
    settlements = rejectResult;
  }

  // Reject any PENDING refunds whose allocations are invalid against updated rides/settlements.
  const rideMap = new Map(cancelResult.rides.map((r) => [r.id, r]));
  const settlementMap = new Map(settlements.map((s) => [s.id, s]));
  const invalidRefundIds = currentState.refunds
    .filter((r) => {
      if (r.status !== 'PENDING') return false;
      if (r.reservedAllocations.length === 0) return true;
      return r.reservedAllocations.some((a) => {
        const targetRide = rideMap.get(a.rideId);
        const targetSettlement = settlementMap.get(a.settlementId);
        return (
          !targetRide ||
          targetRide.status !== 'CANCELLED' ||
          !targetSettlement ||
          targetSettlement.status !== 'CONFIRMED'
        );
      });
    })
    .map((r) => r.id);

  let refunds: ReadonlyArray<RefundRecord> = currentState.refunds;
  for (const rid of invalidRefundIds) {
    const rejectRes = rejectRefund(rid, refunds, nowIso);
    if (typeof rejectRes === 'string') {
      return { success: false, error: rejectRes };
    }
    refunds = rejectRes;
  }

  // Compute outstanding refund obligations for confirmed payments allocated to the cancelled ride.
  const confirmedRefundedMap: Record<string, number> = {};
  for (const r of refunds) {
    if (r.groupId !== currentState.groupId || r.status !== 'CONFIRMED') continue;
    for (const a of r.allocations) {
      if (a.rideId !== rideId) continue;
      const key = `${a.settlementId}:${a.rideId}:${a.debtorMemberId}:${a.creditorMemberId}`;
      confirmedRefundedMap[key] = (confirmedRefundedMap[key] ?? 0) + a.amountPaise;
    }
  }

  const refundObligations: RefundObligation[] = [];
  for (const s of settlements) {
    if (s.groupId !== currentState.groupId || s.status !== 'CONFIRMED') continue;
    for (const alloc of s.allocations) {
      if (alloc.rideId !== rideId) continue;
      const key = `${s.id}:${alloc.rideId}:${alloc.debtorMemberId}:${alloc.creditorMemberId}`;
      const alreadyRefunded = confirmedRefundedMap[key] ?? 0;
      const duePaise = Math.max(0, alloc.amountPaise - alreadyRefunded);
      if (duePaise > 0) {
        refundObligations.push(
          Object.freeze<RefundObligation>({
            settlementId: s.id,
            rideId,
            refundingMemberId: s.recipientMemberId,
            refundingNameSnapshot: s.recipientNameSnapshot,
            receivingMemberId: s.payerMemberId,
            receivingNameSnapshot: s.payerNameSnapshot,
            amountPaise: duePaise,
          }),
        );
      }
    }
  }

  const nextState: FinancialState = {
    ...currentState,
    rides: cancelResult.rides,
    settlements,
    refunds,
    entries: cancelResult.entries,
  };

  return {
    success: true,
    value: {
      state: nextState,
      autoRejectedSettlementIds: affectedSettlementIds,
      autoRejectedRefundIds: invalidRefundIds,
      refundObligations,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Refund operations
// ---------------------------------------------------------------------------

export function applyCreatePendingRefund(
  input: CreatePendingRefundInput,
  currentState: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): OperationResult<{ readonly state: FinancialState; readonly refund: RefundRecord }> {
  const result = createPendingRefund(input, currentState, members, nowIso);
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: result };
}

interface ConfirmRefundValue {
  readonly state: FinancialState;
}

export function applyConfirmRefund(
  refundId: string,
  currentState: FinancialState,
  nowIso: string = new Date().toISOString(),
  members: ReadonlyArray<GroupMember> = [],
): OperationResult<ConfirmRefundValue> {
  const result = confirmRefund(refundId, currentState, nowIso, members);
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: { state: result } };
}

export function applyRejectRefund(
  refundId: string,
  currentState: FinancialState,
  nowIso: string = new Date().toISOString(),
): OperationResult<{ readonly state: FinancialState }> {
  const result = rejectRefund(refundId, currentState.refunds, nowIso);
  if (typeof result === 'string') {
    return { success: false, error: result };
  }
  return { success: true, value: { state: { ...currentState, refunds: result } } };
}

// ---------------------------------------------------------------------------
// 5. createEmptyFinancialState
// ---------------------------------------------------------------------------

export function createEmptyFinancialState(groupId: string): FinancialState {
  return {
    groupId,
    rides: [],
    settlements: [],
    refunds: [],
    entries: [],
  };
}
