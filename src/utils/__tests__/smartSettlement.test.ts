/**
 * BHARDE Phase 4 — Smart Settlement Tests
 */
import { describe, expect, it } from 'vitest';
import type { MemberBalance } from '../../types/finance';
import { computeSmartSettlements } from '../smartSettlement';

function bal(memberId: string, displayName: string, netPaise: number): MemberBalance {
  return Object.freeze({ memberId, displayName, netPaise });
}

describe('computeSmartSettlements', () => {
  it('returns empty array for empty input', () => {
    expect(computeSmartSettlements([])).toHaveLength(0);
  });

  it('returns empty array when all balances are zero', () => {
    expect(
      computeSmartSettlements([
        bal('a', 'Alice', 0),
        bal('b', 'Bob', 0),
      ]),
    ).toHaveLength(0);
  });

  it('handles a simple two-person debt', () => {
    const result = computeSmartSettlements([
      bal('a', 'Alice', 3000),
      bal('b', 'Bob', -3000),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].fromMemberId).toBe('b');
    expect(result[0].toMemberId).toBe('a');
    expect(result[0].amountPaise).toBe(3000);
  });

  it('handles three members with one payer (classic split)', () => {
    // A paid 12000, B and C each owe 4000
    const result = computeSmartSettlements([
      bal('a', 'Alice', 8000),  // A is owed by B + C
      bal('b', 'Bob', -4000),
      bal('c', 'Carol', -4000),
    ]);
    // Should produce 2 suggestions totalling 8000
    expect(result).toHaveLength(2);
    const total = result.reduce((s, r) => s + r.amountPaise, 0);
    expect(total).toBe(8000);
    result.forEach((r) => expect(r.toMemberId).toBe('a'));
  });

  it('minimises number of transactions (greedy)', () => {
    // A owes 3000, B owes 2000, C is owed 5000
    const result = computeSmartSettlements([
      bal('a', 'A', -3000),
      bal('b', 'B', -2000),
      bal('c', 'C', 5000),
    ]);
    // Greedy: largest debtor first → A pays C 3000, B pays C 2000
    expect(result).toHaveLength(2);
    const total = result.reduce((s, r) => s + r.amountPaise, 0);
    expect(total).toBe(5000);
    result.forEach((r) => expect(r.toMemberId).toBe('c'));
  });

  it('is deterministic for the same input', () => {
    const balances = [
      bal('x', 'X', -1000),
      bal('y', 'Y', 1000),
      bal('z', 'Z', -2000),
      bal('w', 'W', 2000),
    ];
    const first = computeSmartSettlements(balances);
    const second = computeSmartSettlements(balances);
    expect(first).toEqual(second);
  });

  it('zero-sum: all suggestions together zero out balances', () => {
    const balances = [
      bal('a', 'A', 5000),
      bal('b', 'B', -3000),
      bal('c', 'C', -2000),
    ];
    const suggestions = computeSmartSettlements(balances);
    const net: Record<string, number> = { a: 5000, b: -3000, c: -2000 };
    for (const s of suggestions) {
      net[s.fromMemberId] += s.amountPaise;
      net[s.toMemberId] -= s.amountPaise;
    }
    expect(Object.values(net).every((v) => v === 0)).toBe(true);
  });

  it('all suggestion amounts are positive', () => {
    const balances = [
      bal('a', 'A', 9000),
      bal('b', 'B', -4000),
      bal('c', 'C', -5000),
    ];
    const result = computeSmartSettlements(balances);
    result.forEach((s) => expect(s.amountPaise).toBeGreaterThan(0));
  });
});
