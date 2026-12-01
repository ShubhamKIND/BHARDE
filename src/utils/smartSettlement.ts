/**
 * BHARDE Phase 4 — Smart Settlement Algorithm
 *
 * Deterministic greedy two-pointer algorithm.
 * Input: array of MemberBalance (derived from ledger).
 * Output: minimal set of payment suggestions that zeroes all balances.
 *
 * This function is READ-ONLY. It never mutates the ledger or its input.
 * "Smart" here means minimal number of transactions, not global optimality.
 * The result is presented to users as a suggestion only.
 */

import type { MemberBalance, SmartSettlementSuggestion } from '../types/finance';

/**
 * Computes a minimal set of settlement suggestions using a greedy two-pointer approach.
 *
 * Validates all input balances before computing transfers:
 * - Rejects non-arrays, invalid records, invalid/empty memberId, duplicate memberIds.
 * - Rejects NaN, Infinity, decimal paise, and unsafe integers.
 *
 * Preserves valid zero balances and deterministic ordering (amount desc, memberId asc).
 */
export function computeSmartSettlements(
  balances: ReadonlyArray<MemberBalance>,
): ReadonlyArray<SmartSettlementSuggestion> {
  if (!Array.isArray(balances)) {
    throw new Error('Smart Settlement input must be an array of MemberBalance.');
  }

  const seenMemberIds = new Set<string>();
  const creditors: Array<{ memberId: string; displayName: string; paise: number }> = [];
  const debtors: Array<{ memberId: string; displayName: string; paise: number }> = [];

  for (const b of balances) {
    if (!b || typeof b !== 'object') {
      throw new Error('Smart Settlement received an invalid balance record.');
    }
    if (typeof b.memberId !== 'string' || b.memberId.trim().length === 0) {
      throw new Error('Smart Settlement balance record has an invalid memberId.');
    }
    if (typeof b.displayName !== 'string') {
      throw new Error(`Smart Settlement balance record for ${b.memberId} has an invalid displayName.`);
    }
    if (seenMemberIds.has(b.memberId)) {
      throw new Error(`Smart Settlement received duplicate memberId: ${b.memberId}.`);
    }
    seenMemberIds.add(b.memberId);

    if (!Number.isSafeInteger(b.netPaise)) {
      throw new Error(
        `Smart Settlement balance for ${b.memberId} must be a safe integer (received ${String(b.netPaise)}).`,
      );
    }

    if (b.netPaise > 0) {
      creditors.push({ memberId: b.memberId, displayName: b.displayName, paise: b.netPaise });
    } else if (b.netPaise < 0) {
      debtors.push({ memberId: b.memberId, displayName: b.displayName, paise: -b.netPaise });
    }
    // netPaise === 0 -> skip
  }

  // Sort descending by amount; tie-break ascending by memberId for determinism.
  const sortDesc = (
    a: { memberId: string; paise: number },
    b: { memberId: string; paise: number },
  ) => {
    if (b.paise !== a.paise) return b.paise - a.paise;
    return a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0;
  };

  creditors.sort(sortDesc);
  debtors.sort(sortDesc);

  const suggestions: SmartSettlementSuggestion[] = [];

  let ci = 0;
  let di = 0;

  while (ci < creditors.length && di < debtors.length) {
    const creditor = creditors[ci];
    const debtor = debtors[di];

    if (creditor.paise === 0) { ci++; continue; }
    if (debtor.paise === 0) { di++; continue; }

    const amount = Math.min(creditor.paise, debtor.paise);

    suggestions.push(
      Object.freeze<SmartSettlementSuggestion>({
        fromMemberId: debtor.memberId,
        fromDisplayName: debtor.displayName,
        toMemberId: creditor.memberId,
        toDisplayName: creditor.displayName,
        amountPaise: amount,
      }),
    );

    creditor.paise -= amount;
    debtor.paise -= amount;

    if (creditor.paise === 0) ci++;
    if (debtor.paise === 0) di++;
  }

  return suggestions;
}
