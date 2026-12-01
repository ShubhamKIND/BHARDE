/**
 * BHARDE Phase 5.6.3 — Durable Pending Ride Submission Storage
 *
 * Persists unconfirmed/uncertain ride submissions across browser reloads
 * and app restarts, strictly scoped by authenticated user and group.
 */

import type { CreateRidePayload } from './ride';

export interface PendingRideSubmission {
  readonly version: 1;
  readonly idempotencyKey: string;
  readonly groupId: string;
  readonly payload: CreateRidePayload;
  readonly error: string;
  readonly userId: string;
  readonly createdAtIso: string;
}

const STORAGE_KEY_PREFIX = 'bharde:pending_ride:';

export function getPendingRideStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

export function savePendingRideSubmission(
  submission: PendingRideSubmission,
): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const key = getPendingRideStorageKey(submission.userId);
    window.localStorage.setItem(key, JSON.stringify(submission));
  } catch {
    // QuotaExceededError or restricted context - fail silently
  }
}

export function loadPendingRideSubmission(
  userId: string,
): PendingRideSubmission | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const key = getPendingRideStorageKey(userId);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      window.localStorage.removeItem(key);
      return null;
    }

    if (!parsed || typeof parsed !== 'object') {
      window.localStorage.removeItem(key);
      return null;
    }

    const item = parsed as Record<string, unknown>;
    if (
      item.version !== 1 ||
      item.userId !== userId ||
      typeof item.idempotencyKey !== 'string' ||
      !item.idempotencyKey.trim() ||
      typeof item.groupId !== 'string' ||
      !item.groupId.trim() ||
      typeof item.error !== 'string' ||
      !item.payload ||
      typeof item.payload !== 'object'
    ) {
      window.localStorage.removeItem(key);
      return null;
    }

    const payload = item.payload as Record<string, unknown>;
    if (
      typeof payload.groupId !== 'string' ||
      payload.groupId !== item.groupId ||
      typeof payload.totalPaise !== 'number' ||
      payload.totalPaise <= 0 ||
      typeof payload.paidByMemberId !== 'string' ||
      !payload.paidByMemberId.trim() ||
      !Array.isArray(payload.shares) ||
      payload.shares.length === 0
    ) {
      window.localStorage.removeItem(key);
      return null;
    }

    return item as unknown as PendingRideSubmission;
  } catch {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(getPendingRideStorageKey(userId));
      }
    } catch {
      // ignore
    }
    return null;
  }
}

export function clearPendingRideSubmission(userId: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(getPendingRideStorageKey(userId));
  } catch {
    // ignore
  }
}
