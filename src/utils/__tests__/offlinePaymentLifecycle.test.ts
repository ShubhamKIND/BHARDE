/**
 * BHARDE Phase 4.5 — Financial Consistency & Two-Party Offline Payment Tests
 */

import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS } from '../../data/mockData';
import {
  SEED_FINANCIAL_STATE_CF,
  SEED_FINANCIAL_STATE_DC,
} from '../../data/seedFinancialState';
import { appFinancialReducer, createInitialAppState } from '../appReducer';
import { computeGroupBalances } from '../ledger';
import { deriveGroupProjection, deriveHomeProjection } from '../projections';
import { reconcileGroupFinancials } from '../reconciliation';

const NOW = '2026-11-28T13:00:00.000Z';

function setupStoreWithShubhamDebt() {
  // In College Friends, add a ride where Meera (mem-cf-2) pays ₹200 for Shubham + Meera
  // so Shubham (mem-cf-1) owes Meera ₹100 (10000 paise)
  let store = createInitialAppState();
  store = appFinancialReducer(store, {
    type: 'ADD_RIDE',
    payload: {
      groupId: 'college-friends',
      totalPaise: 20000,
      paidByMemberId: 'mem-cf-2',
      paidByName: 'Meera',
      splitType: 'equal',
      shares: [
        { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 10000 },
        { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 10000 },
      ],
      dateTimeIso: NOW,
      dateTimeLabel: 'Today, 1:00 PM',
      description: 'Campus to Station',
    },
    nowIso: NOW,
  });
  return {
    store,
    rideId: store.financialStates['college-friends'].rides[0].id,
  };
}

describe('Task 1: Financial data consistency', () => {
  it('seed data passes reconciliation and initial activities match ledger records', () => {
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, SEED_FINANCIAL_STATE_CF, NOW)
        .allPassed,
    ).toBe(true);
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, SEED_FINANCIAL_STATE_DC, NOW)
        .allPassed,
    ).toBe(true);

    const store = createInitialAppState();
    // Initial activities must match seed ledger (₹120, ₹30, ₹90, ₹30) — no stale ₹140/₹440
    expect(store.activities.every((a) => a.amountPaise !== undefined)).toBe(true);
    expect(store.activities.some((a) => a.amountInr === 140)).toBe(false);
    expect(store.activities.some((a) => a.amountInr === 440)).toBe(false);

    const home = deriveHomeProjection(
      store.groups,
      store.financialStates,
      MOCK_GROUP_MEMBERS,
    );
    expect(home.totalYouGetPaise).toBe(6000);
    expect(home.totalYouOwePaise).toBe(0);

    const cfProj = deriveGroupProjection(
      'college-friends',
      store.financialStates['college-friends'],
      MOCK_GROUP_MEMBERS,
    );
    expect(cfProj.smartSettlements.reduce((s, t) => s + t.amountPaise, 0)).toBe(
      6000,
    );
    expect(
      cfProj.rideHistory[0].debts.reduce((s, d) => s + d.remainingDebtPaise, 0),
    ).toBe(6000);
  });
});

describe('Task 2: Two-party offline payment confirmation lifecycle', () => {
  it('supports Cash and Manual UPI partial payment reporting, pending reservations, and receiver confirmation', () => {
    const { store: initial } = setupStoreWithShubhamDebt();
    const beforeBal = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      initial.financialStates['college-friends'].entries,
    );
    const shubhamBefore = beforeBal.find((b) => b.memberId === 'mem-cf-1')!.netPaise;
    const meeraBefore = beforeBal.find((b) => b.memberId === 'mem-cf-2')!.netPaise;
    expect(shubhamBefore).toBe(-4000); // +6000 seed - 10000 ride
    expect(meeraBefore).toBe(10000);

    // 1 & 3. Payer reports ₹40 Cash payment
    let store = appFinancialReducer(initial, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 4000,
      paymentMethod: 'CASH',
      note: 'Paid at gate',
      nowIso: NOW,
    });
    expect(store.lastError).toBeNull();
    expect(store.notifications).toHaveLength(1);
    expect(store.notifications[0].status).toBe('PENDING_CONFIRMATION');
    expect(store.notifications[0].paymentMethod).toBe('CASH');

    // 4. Pending request does NOT affect confirmed balances
    const pendingBal = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      store.financialStates['college-friends'].entries,
    );
    expect(pendingBal.find((b) => b.memberId === 'mem-cf-1')!.netPaise).toBe(
      shubhamBefore,
    );

    const settlementId1 = store.notifications[0].settlementId;

    // 6. Payer CANNOT confirm their own request
    const selfConfirm = appFinancialReducer(store, {
      type: 'CONFIRM_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId1,
      actorMemberId: 'mem-cf-1',
      nowIso: NOW,
    });
    expect(selfConfirm.lastError).toContain('Payer cannot confirm');
    expect(
      selfConfirm.financialStates['college-friends'].settlements.find(
        (s) => s.id === settlementId1,
      )?.status,
    ).toBe('PENDING');

    // 7. Unrelated group member CANNOT confirm or reject
    const unrelatedConfirm = appFinancialReducer(store, {
      type: 'CONFIRM_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId1,
      actorMemberId: 'mem-cf-3',
      nowIso: NOW,
    });
    expect(unrelatedConfirm.lastError).toContain('Only the payment receiver');

    const unrelatedReject = appFinancialReducer(store, {
      type: 'REJECT_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId1,
      actorMemberId: 'mem-cf-3',
      nowIso: NOW,
    });
    expect(unrelatedReject.lastError).toContain('Only the payment receiver');

    // 5 & 10. Receiver (Meera) confirms ₹40 Cash -> remaining debt is ₹60
    store = appFinancialReducer(store, {
      type: 'CONFIRM_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId1,
      actorMemberId: 'mem-cf-2',
      nowIso: NOW,
    });
    expect(store.lastError).toBeNull();
    expect(store.notifications[0].status).toBe('CONFIRMED');

    const afterConfirmBal = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      store.financialStates['college-friends'].entries,
    );
    expect(afterConfirmBal.find((b) => b.memberId === 'mem-cf-1')!.netPaise).toBe(
      shubhamBefore + 4000,
    );
    expect(afterConfirmBal.find((b) => b.memberId === 'mem-cf-2')!.netPaise).toBe(
      meeraBefore - 4000,
    );

    // 12. Duplicate confirmation cannot post duplicate ledger entries
    const entryCountBeforeDup =
      store.financialStates['college-friends'].entries.length;
    store = appFinancialReducer(store, {
      type: 'CONFIRM_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId1,
      actorMemberId: 'mem-cf-2',
      nowIso: NOW,
    });
    expect(store.financialStates['college-friends'].entries).toHaveLength(
      entryCountBeforeDup,
    );

    // 2. Payer reports remaining ₹60 via Manual UPI
    store = appFinancialReducer(store, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 6000,
      paymentMethod: 'MANUAL_UPI',
      nowIso: NOW,
    });
    expect(store.lastError).toBeNull();
    expect(store.notifications[0].paymentMethod).toBe('MANUAL_UPI');

    // 11. Multiple pending requests cannot over-allocate the same debt
    const overAllocate = appFinancialReducer(store, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 1000,
      paymentMethod: 'CASH',
      nowIso: NOW,
    });
    expect(overAllocate.lastError).toBeTruthy();

    // Confirm remaining ₹60 -> reconciliation passes
    const settlementId2 = store.notifications[0].settlementId;
    store = appFinancialReducer(store, {
      type: 'CONFIRM_PAYMENT',
      groupId: 'college-friends',
      settlementId: settlementId2,
      actorMemberId: 'mem-cf-2',
      nowIso: NOW,
    });
    expect(
      reconcileGroupFinancials(
        MOCK_GROUP_MEMBERS,
        store.financialStates['college-friends'],
        NOW,
      ).allPassed,
    ).toBe(true);
  });

  it('releases reservation on receiver rejection, rejects invalid amounts/overpayments, and preserves cancellation', () => {
    const { store: initial, rideId } = setupStoreWithShubhamDebt();

    // 13. Invalid amounts and overpayments are rejected
    const zeroPay = appFinancialReducer(initial, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 0,
      paymentMethod: 'CASH',
      nowIso: NOW,
    });
    expect(zeroPay.lastError).toBeTruthy();

    const overPay = appFinancialReducer(initial, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 15000,
      paymentMethod: 'MANUAL_UPI',
      nowIso: NOW,
    });
    expect(overPay.lastError).toBeTruthy();

    // Report ₹70, receiver rejects -> reservation released, balances unchanged
    let store = appFinancialReducer(initial, {
      type: 'REPORT_PAYMENT',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-1',
      recipientMemberId: 'mem-cf-2',
      amountPaise: 7000,
      paymentMethod: 'MANUAL_UPI',
      nowIso: NOW,
    });
    const setId = store.notifications[0].settlementId;
    store = appFinancialReducer(store, {
      type: 'REJECT_PAYMENT',
      groupId: 'college-friends',
      settlementId: setId,
      actorMemberId: 'mem-cf-2',
      nowIso: NOW,
    });
    expect(store.lastError).toBeNull();
    expect(store.notifications[0].status).toBe('REJECTED');

    const projAfterReject = deriveGroupProjection(
      'college-friends',
      store.financialStates['college-friends'],
      MOCK_GROUP_MEMBERS,
    );
    expect(
      projAfterReject.outstandingDebts.find(
        (d) => d.debtorMemberId === 'mem-cf-1' && d.creditorMemberId === 'mem-cf-2',
      )?.availablePaise,
    ).toBe(10000);

    // 15. Cancelling the ride reverses charges and passes reconciliation
    store = appFinancialReducer(store, {
      type: 'CANCEL_RIDE',
      groupId: 'college-friends',
      rideId,
      nowIso: NOW,
    });
    expect(
      reconcileGroupFinancials(
        MOCK_GROUP_MEMBERS,
        store.financialStates['college-friends'],
        NOW,
      ).allPassed,
    ).toBe(true);
  });
});
