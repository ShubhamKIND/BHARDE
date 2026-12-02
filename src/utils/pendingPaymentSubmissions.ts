/**
 * BHARDE Phase 5.6.5 — Durable Pending Payment Submission Storage
 *
 * Persists unconfirmed/uncertain payment-report submissions in localStorage
 * across browser reloads and app restarts, strictly scoped by authenticated
 * user and group.
 */

import type { PaymentMethod } from '../types/finance';
import type { ReportPaymentAllocationInput } from '../lib/groupService';

export interface PendingPaymentPayload {
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly paymentMethod: PaymentMethod;
  readonly allocations: ReadonlyArray<ReportPaymentAllocationInput>;
  readonly note?: string;
  readonly recipientUpiId?: string;
}

export interface PendingPaymentSubmission {
  readonly version: 1;
  readonly idempotencyKey: string;
  readonly groupId: string;
  readonly payload: PendingPaymentPayload;
  readonly error: string;
  readonly userId: string;
  readonly createdAtIso: string;
}

const STORAGE_KEY_PREFIX = 'bharde:pending_payment:';

export function getPendingPaymentStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

export function hasPendingPaymentSubmission(userId: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(getPendingPaymentStorageKey(userId)) !== null;
  } catch {
    return true;
  }
}

function isSafeIntegerAmount(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= 10000000000;
}

export function isValidPendingPaymentSubmission(
  value: unknown,
  expectedUserId: string,
): value is PendingPaymentSubmission {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (
    item.version !== 1
    || item.userId !== expectedUserId
    || typeof item.idempotencyKey !== 'string'
    || !item.idempotencyKey.trim()
    || typeof item.groupId !== 'string'
    || !item.groupId.trim()
    || typeof item.error !== 'string'
    || typeof item.createdAtIso !== 'string'
    || !Number.isFinite(Date.parse(item.createdAtIso))
    || !item.payload
    || typeof item.payload !== 'object'
  ) {
    return false;
  }

  const payload = item.payload as Record<string, unknown>;
  if (
    typeof payload.groupId !== 'string'
    || payload.groupId !== item.groupId
    || !isSafeIntegerAmount(payload.amountPaise)
    || typeof payload.payerMemberId !== 'string'
    || !payload.payerMemberId.trim()
    || typeof payload.recipientMemberId !== 'string'
    || !payload.recipientMemberId.trim()
    || (payload.paymentMethod !== 'CASH' && payload.paymentMethod !== 'MANUAL_UPI')
    || (payload.note !== undefined
      && (typeof payload.note !== 'string' || payload.note.length > 280))
    || (payload.recipientUpiId !== undefined
      && (typeof payload.recipientUpiId !== 'string' || payload.recipientUpiId.length > 100))
    || !Array.isArray(payload.allocations)
    || payload.allocations.length === 0
  ) {
    return false;
  }

  let allocationSum = 0;
  const rideIds = new Set<string>();
  for (const allocation of payload.allocations) {
    if (!allocation || typeof allocation !== 'object') return false;
    const valueAllocation = allocation as Record<string, unknown>;
    if (
      typeof valueAllocation.rideId !== 'string'
      || !valueAllocation.rideId.trim()
      || typeof valueAllocation.debtorMemberId !== 'string'
      || !valueAllocation.debtorMemberId.trim()
      || typeof valueAllocation.creditorMemberId !== 'string'
      || !valueAllocation.creditorMemberId.trim()
      || !isSafeIntegerAmount(valueAllocation.amountPaise)
      || valueAllocation.creditorMemberId !== payload.recipientMemberId
      || valueAllocation.debtorMemberId !== payload.payerMemberId
    ) {
      return false;
    }
    if (rideIds.has(valueAllocation.rideId)) return false;
    rideIds.add(valueAllocation.rideId);
    allocationSum += valueAllocation.amountPaise;
  }

  return allocationSum === payload.amountPaise;
}

/**
 * Persist a pending payment. Returns false when storage is missing, throws,
 * or does not read back the same record. Callers must not send the payment
 * RPC after a false result.
 */
export function savePendingPaymentSubmission(
  submission: PendingPaymentSubmission,
): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    if (!isValidPendingPaymentSubmission(submission, submission.userId)) return false;
    const key = getPendingPaymentStorageKey(submission.userId);
    const serialized = JSON.stringify(submission);
    window.localStorage.setItem(key, serialized);
    if (window.localStorage.getItem(key) !== serialized) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // The write could not be verified. The caller still must not send the RPC.
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function loadPendingPaymentSubmission(
  userId: string,
): PendingPaymentSubmission | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const key = getPendingPaymentStorageKey(userId);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Preserve malformed evidence; it must not be silently deleted.
      return null;
    }

    if (!isValidPendingPaymentSubmission(parsed, userId)) return null;
    return parsed;
  } catch {
    // Storage read failures are ambiguous; preserve the key and return no state.
    return null;
  }
}

export function clearPendingPaymentSubmission(userId: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;

    const key = getPendingPaymentStorageKey(userId);
    window.localStorage.removeItem(key);

    return window.localStorage.getItem(key) === null;
  } catch {
    return false;
  }
}