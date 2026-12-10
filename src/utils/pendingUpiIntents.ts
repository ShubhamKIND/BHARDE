/**
 * BHARDE Phase 2 — External UPI Payment Recovery & Interruption Handling
 *
 * Persists pre-launch UPI intent attempts in localStorage across browser
 * reloads, app backgrounding, and Android process death.
 *
 * Guarantees:
 * - Scoped strictly by authenticated user ID.
 * - Stores minimal required metadata only (no full UPI IDs or banking credentials).
 * - Enforces a strict 24-hour TTL.
 * - Safe write-verification with rollback on mismatch.
 * - Expired or malformed records are handled gracefully without exceptions.
 */

export interface PendingUpiIntent {
  readonly version: 1;
  readonly userId: string;
  readonly groupId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  readonly creditorDisplayName: string;
  readonly amountPaise: number;
  readonly launchedAtIso: string;
}

export const PENDING_UPI_INTENT_STORAGE_PREFIX = 'bharde:pending_upi_intent:';
export const PENDING_UPI_INTENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export function getPendingUpiIntentStorageKey(userId: string): string {
  return `${PENDING_UPI_INTENT_STORAGE_PREFIX}${userId}`;
}

function isSafeIntegerAmount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 10000000000
  );
}

export function isPendingUpiIntentExpired(
  intent: { launchedAtIso: string },
  nowMs: number = Date.now(),
): boolean {
  const launchedMs = Date.parse(intent.launchedAtIso);
  if (!Number.isFinite(launchedMs)) {
    return true;
  }
  // If launched in the future by more than 5 minutes (clock skew), treat as invalid/expired
  if (launchedMs > nowMs + 5 * 60 * 1000) {
    return true;
  }
  return nowMs - launchedMs > PENDING_UPI_INTENT_TTL_MS;
}

export function isValidPendingUpiIntent(
  value: unknown,
  expectedUserId: string,
  nowMs: number = Date.now(),
): value is PendingUpiIntent {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;

  if (
    item.version !== 1 ||
    item.userId !== expectedUserId ||
    typeof item.groupId !== 'string' ||
    !item.groupId.trim() ||
    typeof item.debtorMemberId !== 'string' ||
    !item.debtorMemberId.trim() ||
    typeof item.creditorMemberId !== 'string' ||
    !item.creditorMemberId.trim() ||
    typeof item.creditorDisplayName !== 'string' ||
    !item.creditorDisplayName.trim() ||
    item.creditorDisplayName.length > 100 ||
    !isSafeIntegerAmount(item.amountPaise) ||
    typeof item.launchedAtIso !== 'string' ||
    !Number.isFinite(Date.parse(item.launchedAtIso))
  ) {
    return false;
  }

  if (isPendingUpiIntentExpired({ launchedAtIso: item.launchedAtIso }, nowMs)) {
    return false;
  }

  return true;
}

/**
 * Persists a pending UPI intent before launching the external UPI app.
 * Returns true only if the write succeeded and was verified.
 */
export function savePendingUpiIntent(intent: PendingUpiIntent): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    if (!isValidPendingUpiIntent(intent, intent.userId)) return false;

    const key = getPendingUpiIntentStorageKey(intent.userId);
    const serialized = JSON.stringify(intent);
    window.localStorage.setItem(key, serialized);

    if (window.localStorage.getItem(key) !== serialized) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore removal error
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads and validates a pending UPI intent for the user.
 * If expired, cleans it up and returns null.
 */
export function loadPendingUpiIntent(
  userId: string,
  nowMs: number = Date.now(),
): PendingUpiIntent | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const key = getPendingUpiIntentStorageKey(userId);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Malformed JSON: preserve evidence or clean up safely
      return null;
    }

    if (!parsed || typeof parsed !== 'object') {
      return null;
    }

    const candidate = parsed as Record<string, unknown>;
    if (
      typeof candidate.launchedAtIso === 'string' &&
      isPendingUpiIntentExpired({ launchedAtIso: candidate.launchedAtIso }, nowMs)
    ) {
      // Intent expired after 24h: clean it up
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore storage error
      }
      return null;
    }

    if (!isValidPendingUpiIntent(parsed, userId, nowMs)) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Clears the pending UPI intent record for the given user.
 */
export function clearPendingUpiIntent(userId: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const key = getPendingUpiIntentStorageKey(userId);
    window.localStorage.removeItem(key);
    return window.localStorage.getItem(key) === null;
  } catch {
    return false;
  }
}

/**
 * Checks whether an unexpired pending UPI intent exists for the user.
 */
export function hasPendingUpiIntent(userId: string): boolean {
  return loadPendingUpiIntent(userId) !== null;
}
