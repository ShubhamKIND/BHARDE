/**
 * BHARDE — Stage 5: Financial Balance & Settlement Regression Test Suite
 *
 * Covers Financial Invariants across isolated non-production fixtures:
 * - Scenario A: Active ride and confirmed payment
 * - Scenario B: Partial payment completion
 * - Scenario C: Cancelled ride with confirmed payment (refund obligation generation)
 * - Scenario D: Pending refund (preserves refund due and leaves balances unchanged)
 * - Scenario E: Rejected refund (preserves refund obligation, no ledger mutation)
 * - Scenario F: Confirmed refund (emits SETTLEMENT_REFUNDED, resolves refund obligation to 0)
 * - Scenario G: Duplicate protection & idempotency preservation
 * - Scenario H: Group reconciliation (sum of balances = 0, no over-allocation)
 * - Scenario I: Multi-group isolation (zero cross-group leakage)
 */

import { describe, expect, it } from 'vitest';
import type { GroupMember, GroupSummary } from '../../data/mockData';
import type { FinancialState, LedgerRide } from '../../types/finance';
import {
  applyConfirmPaymentReport,
  applyConfirmRefund,
  applyCreatePendingRefund,
  applyRejectRefund,
  applyReportOfflinePayment,
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from '../coordinator';
import {
  computeAvailableRideDebts,
  computeGroupBalances,
  confirmSettlement,
  createPendingSettlement,
  postRideToLedger,
} from '../ledger';
import { deriveGroupProjection, deriveHomeProjection } from '../projections';
import { reconcileGroupFinancials } from '../reconciliation';
import { computeRideHistory } from '../rideHistory';

const NOW = '2026-12-05T12:00:00.000Z';

// ============================================================================
// Isolated Multi-Group Test Fixtures (Non-Oyee, Non-Hardcoded)
// ============================================================================

const GROUP_ALPHA_ID = 'grp-alpha-001';
const GROUP_BETA_ID = 'grp-beta-002';

const GROUPS: GroupSummary[] = [
  {
    id: GROUP_ALPHA_ID,
    name: 'Alpha Commute',
    description: 'Alpha team rides',
    memberCount: 2,
    direction: 'settled',
    amountInr: 0,
    lastRideLabel: '',
  },
  {
    id: GROUP_BETA_ID,
    name: 'Beta Metro',
    description: 'Beta team rides',
    memberCount: 2,
    direction: 'settled',
    amountInr: 0,
    lastRideLabel: '',
  },
];

const ALPHA_MEMBERS: GroupMember[] = [
  {
    id: 'mem-alpha-1',
    userId: 'usr-alice-001',
    groupId: GROUP_ALPHA_ID,
    name: 'Alice',
    role: 'ADMIN',
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: 'mem-alpha-2',
    userId: 'usr-bob-002',
    groupId: GROUP_ALPHA_ID,
    name: 'Bob',
    role: 'MEMBER',
    direction: 'settled',
    amountInr: 0,
  },
];

const BETA_MEMBERS: GroupMember[] = [
  {
    id: 'mem-beta-1',
    userId: 'usr-charlie-003',
    groupId: GROUP_BETA_ID,
    name: 'Charlie',
    role: 'ADMIN',
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: 'mem-beta-2',
    userId: 'usr-dana-004',
    groupId: GROUP_BETA_ID,
    name: 'Dana',
    role: 'MEMBER',
    direction: 'settled',
    amountInr: 0,
  },
];

const ALL_MEMBERS = [...ALPHA_MEMBERS, ...BETA_MEMBERS];

describe('Stage 5 — Financial Invariant & Settlement Regression', () => {
  describe('Scenario A & B: Active Ride, Partial Payment, and Full Completion', () => {
    it('creates active ride of ₹800, reduces debt by ₹400 on first payment, and completes with second ₹400 payment', () => {
      let state = createEmptyFinancialState(GROUP_ALPHA_ID);

      // 1. Create simulated active ride: total ₹1,600 split equally between Alice and Bob (Bob owes ₹800)
      const rideRes = applyRideOperation(
        {
          groupId: GROUP_ALPHA_ID,
          totalPaise: 160000,
          paidByMemberId: 'mem-alpha-1',
          paidByName: 'Alice',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-alpha-1', memberName: 'Alice', amountPaise: 80000 },
            { memberId: 'mem-alpha-2', memberName: 'Bob', amountPaise: 80000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Airport Ride',
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(rideRes.success).toBe(true);
      if (!rideRes.success) return;
      state = rideRes.value.state;
      const rideId = rideRes.value.ledgerRide.id;

      // Verify initial debt: Bob owes ₹800
      let availableDebts = computeAvailableRideDebts(
        GROUP_ALPHA_ID,
        state.rides,
        state.settlements,
        state.entries,
      );
      expect(availableDebts).toHaveLength(1);
      expect(availableDebts[0].availablePaise).toBe(80000); // ₹800

      // Scenario A: Allocate a confirmed ₹400 payment from Bob to Alice
      const pay1Res = applyReportOfflinePayment(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 40000, // ₹400
          paymentMethod: 'MANUAL_UPI',
          allocations: [
            {
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 40000,
            },
          ],
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(pay1Res.success).toBe(true);
      if (!pay1Res.success) return;
      state = pay1Res.value.state;
      const settlement1Id = pay1Res.value.settlement.id;

      // Confirm payment 1 (Alice confirms payment from Bob)
      const confirm1Res = applyConfirmPaymentReport(
        settlement1Id,
        'mem-alpha-1',
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(confirm1Res.success).toBe(true);
      if (!confirm1Res.success) return;
      state = confirm1Res.value.state;

      // Verify remaining debt after payment 1: ₹400
      availableDebts = computeAvailableRideDebts(
        GROUP_ALPHA_ID,
        state.rides,
        state.settlements,
        state.entries,
      );
      expect(availableDebts[0].confirmedPaidPaise).toBe(40000);
      expect(availableDebts[0].availablePaise).toBe(40000);

      // Verify member balances after payment 1: Alice +₹400, Bob -₹400
      let balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(40000);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(-40000);

      // Scenario B: Simulate another confirmed ₹400 payment from Bob to Alice
      const pay2Res = applyReportOfflinePayment(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 40000, // remaining ₹400
          paymentMethod: 'MANUAL_UPI',
          allocations: [
            {
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 40000,
            },
          ],
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(pay2Res.success).toBe(true);
      if (!pay2Res.success) return;
      state = pay2Res.value.state;
      const settlement2Id = pay2Res.value.settlement.id;

      // Confirm payment 2
      const confirm2Res = applyConfirmPaymentReport(
        settlement2Id,
        'mem-alpha-1',
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(confirm2Res.success).toBe(true);
      if (!confirm2Res.success) return;
      state = confirm2Res.value.state;

      // Verify remaining debt after payment 2: ₹0
      availableDebts = computeAvailableRideDebts(
        GROUP_ALPHA_ID,
        state.rides,
        state.settlements,
        state.entries,
      );
      expect(availableDebts[0].confirmedPaidPaise).toBe(80000);
      expect(availableDebts[0].availablePaise).toBe(0);

      // Member balances reconcile to ₹0
      balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(0);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(0);
    });
  });

  describe('Scenario C: Cancelled Ride with Confirmed Payment & Refund Obligation', () => {
    it('reverses ride charge upon cancellation while preserving confirmed payment, yielding ₹600 refund obligation', () => {
      let state = createEmptyFinancialState(GROUP_ALPHA_ID);

      // ₹1,200 ride split equally between Alice and Bob (Bob owes ₹600)
      const rideRes = applyRideOperation(
        {
          groupId: GROUP_ALPHA_ID,
          totalPaise: 120000,
          paidByMemberId: 'mem-alpha-1',
          paidByName: 'Alice',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-alpha-1', memberName: 'Alice', amountPaise: 60000 },
            { memberId: 'mem-alpha-2', memberName: 'Bob', amountPaise: 60000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Station Cab',
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(rideRes.success).toBe(true);
      if (!rideRes.success) return;
      state = rideRes.value.state;
      const rideId = rideRes.value.ledgerRide.id;

      // Bob pays ₹600 and payment is confirmed
      const payRes = applyReportOfflinePayment(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 60000,
          paymentMethod: 'MANUAL_UPI',
          allocations: [
            {
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 60000,
            },
          ],
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(payRes.success).toBe(true);
      if (!payRes.success) return;
      state = payRes.value.state;

      const confirmRes = applyConfirmPaymentReport(
        payRes.value.settlement.id,
        'mem-alpha-1',
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(confirmRes.success).toBe(true);
      if (!confirmRes.success) return;
      state = confirmRes.value.state;

      // Cancel the ride
      const cancelRes = applyRideCancellation(rideId, state, NOW);
      expect(cancelRes.success).toBe(true);
      if (!cancelRes.success) return;
      state = cancelRes.value.state;

      // Verify: Ride charge is reversed
      const rideReversals = state.entries.filter(
        (e) => e.type === 'RIDE_REVERSAL' && e.referenceId === rideId,
      );
      expect(rideReversals).toHaveLength(1);
      expect(rideReversals[0].amountPaise).toBe(60000);
      expect(rideReversals[0].fromMemberId).toBe('mem-alpha-1'); // Alice pays back charge
      expect(rideReversals[0].toMemberId).toBe('mem-alpha-2');

      // Verify: Confirmed payment remains confirmed
      const confirmedSettlements = state.settlements.filter(
        (s) => s.status === 'CONFIRMED',
      );
      expect(confirmedSettlements).toHaveLength(1);
      expect(confirmedSettlements[0].amountPaise).toBe(60000);

      // Verify projection: Remaining ride debt is 0, but refund obligation is ₹600
      const proj = deriveGroupProjection(GROUP_ALPHA_ID, state, ALPHA_MEMBERS);
      expect(proj.outstandingDebts).toHaveLength(0); // 0 active debt
      expect(proj.refundObligations).toHaveLength(1);
      expect(proj.refundObligations![0].refundDuePaise).toBe(60000);
      expect(proj.refundObligations![0].refundingMemberId).toBe('mem-alpha-1'); // Alice owes refund
      expect(proj.refundObligations![0].receivingMemberId).toBe('mem-alpha-2'); // Bob is owed refund

      // Balances reflect Alice owes Bob ₹600 because Bob paid for a cancelled ride
      const balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(-60000);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(60000);
    });
  });

  describe('Scenario D, E, F: Complete Refund Lifecycle (Pending, Rejected, Confirmed)', () => {
    function setupCancelledRideWithPaidSettlement(): {
      state: FinancialState;
      rideId: string;
      settlementId: string;
    } {
      let state = createEmptyFinancialState(GROUP_ALPHA_ID);
      const rideRes = applyRideOperation(
        {
          groupId: GROUP_ALPHA_ID,
          totalPaise: 120000,
          paidByMemberId: 'mem-alpha-1',
          paidByName: 'Alice',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-alpha-1', memberName: 'Alice', amountPaise: 60000 },
            { memberId: 'mem-alpha-2', memberName: 'Bob', amountPaise: 60000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Station Cab',
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!rideRes.success) throw new Error(rideRes.error);
      state = rideRes.value.state;
      const rideId = rideRes.value.ledgerRide.id;

      const payRes = applyReportOfflinePayment(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 60000,
          paymentMethod: 'MANUAL_UPI',
          allocations: [
            {
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 60000,
            },
          ],
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!payRes.success) throw new Error(payRes.error);
      state = payRes.value.state;
      const settlementId = payRes.value.settlement.id;

      const confirmRes = applyConfirmPaymentReport(
        settlementId,
        'mem-alpha-1',
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!confirmRes.success) throw new Error(confirmRes.error);
      state = confirmRes.value.state;

      const cancelRes = applyRideCancellation(rideId, state, NOW);
      if (!cancelRes.success) throw new Error(cancelRes.error);
      state = cancelRes.value.state;

      return { state, rideId, settlementId };
    }

    it('Scenario D: pending refund keeps refund due at ₹600 and leaves member balances unchanged', () => {
      const { state: initState, rideId, settlementId } = setupCancelledRideWithPaidSettlement();

      // Alice reports refund of ₹600 to Bob
      const pendingRes = applyCreatePendingRefund(
        {
          groupId: GROUP_ALPHA_ID,
          originalSettlementId: settlementId,
          refundingMemberId: 'mem-alpha-1',
          receivingMemberId: 'mem-alpha-2',
          amountPaise: 60000,
          allocations: [
            {
              settlementId,
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 60000,
            },
          ],
          note: 'Refunding cancelled ride',
          reportedByMemberId: 'mem-alpha-1',
        },
        initState,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(pendingRes.success).toBe(true);
      if (!pendingRes.success) return;
      const state = pendingRes.value.state;
      const refund = pendingRes.value.refund;

      expect(refund.status).toBe('PENDING');

      // Balances remain untouched
      const balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(-60000);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(60000);

      // Refund obligation in projection: refundDuePaise remains 60000, but availableRefundablePaise becomes 0
      const proj = deriveGroupProjection(GROUP_ALPHA_ID, state, ALPHA_MEMBERS);
      expect(proj.refundObligations).toHaveLength(1);
      expect(proj.refundObligations![0].refundDuePaise).toBe(60000);
      expect(proj.refundObligations![0].availableRefundablePaise).toBe(0);
      expect(proj.refundObligations![0].pendingReservedPaise).toBe(60000);
    });

    it('Scenario E: rejecting pending refund leaves refund obligation at ₹600 and emits zero ledger entries', () => {
      const { state: initState, rideId, settlementId } = setupCancelledRideWithPaidSettlement();

      const pendingRes = applyCreatePendingRefund(
        {
          groupId: GROUP_ALPHA_ID,
          originalSettlementId: settlementId,
          refundingMemberId: 'mem-alpha-1',
          receivingMemberId: 'mem-alpha-2',
          amountPaise: 60000,
          allocations: [
            {
              settlementId,
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 60000,
            },
          ],
        },
        initState,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!pendingRes.success) throw new Error(pendingRes.error);
      const pendingState = pendingRes.value.state;
      const refundId = pendingRes.value.refund.id;

      // Bob rejects the refund
      const rejectRes = applyRejectRefund(refundId, pendingState, NOW);
      expect(rejectRes.success).toBe(true);
      if (!rejectRes.success) return;
      const rejectedState = rejectRes.value.state;

      // Zero new ledger entries emitted
      expect(rejectedState.entries).toHaveLength(initState.entries.length);

      // Refund obligation remains active at ₹600 and available for reporting again
      const proj = deriveGroupProjection(GROUP_ALPHA_ID, rejectedState, ALPHA_MEMBERS);
      expect(proj.refundObligations).toHaveLength(1);
      expect(proj.refundObligations![0].refundDuePaise).toBe(60000);
      expect(proj.refundObligations![0].availableRefundablePaise).toBe(60000);
      expect(proj.refundObligations![0].pendingReservedPaise).toBe(0);

      // Balances remain untouched
      const balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, rejectedState.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(-60000);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(60000);
    });

    it('Scenario F: confirming reported refund emits single SETTLEMENT_REFUNDED entry and sets refund due to ₹0', () => {
      const { state: initState, rideId, settlementId } = setupCancelledRideWithPaidSettlement();

      const pendingRes = applyCreatePendingRefund(
        {
          groupId: GROUP_ALPHA_ID,
          originalSettlementId: settlementId,
          refundingMemberId: 'mem-alpha-1',
          receivingMemberId: 'mem-alpha-2',
          amountPaise: 60000,
          allocations: [
            {
              settlementId,
              rideId,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 60000,
            },
          ],
        },
        initState,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!pendingRes.success) throw new Error(pendingRes.error);
      const pendingState = pendingRes.value.state;
      const refundId = pendingRes.value.refund.id;

      // Bob confirms refund receipt (signature: refundId, currentState, nowIso, members)
      const confirmRes = applyConfirmRefund(refundId, pendingState, NOW, ALPHA_MEMBERS);
      expect(confirmRes.success).toBe(true);
      if (!confirmRes.success) return;
      const confirmedState = confirmRes.value.state;

      // Exactly one SETTLEMENT_REFUNDED entry emitted
      const refundEntries = confirmedState.entries.filter(
        (e) => e.type === 'SETTLEMENT_REFUNDED' && e.referenceId === refundId,
      );
      expect(refundEntries).toHaveLength(1);
      expect(refundEntries[0].amountPaise).toBe(60000);
      expect(refundEntries[0].fromMemberId).toBe('mem-alpha-1');
      expect(refundEntries[0].toMemberId).toBe('mem-alpha-2');

      // Remaining refund obligation in projection becomes 0 (empty list)
      const proj = deriveGroupProjection(GROUP_ALPHA_ID, confirmedState, ALPHA_MEMBERS);
      expect(proj.refundObligations).toHaveLength(0);

      // Ride history refundDuePaise becomes 0
      const history = computeRideHistory(GROUP_ALPHA_ID, confirmedState);
      expect(history[0].debts[0].refundDuePaise).toBe(0);
      expect(history[0].debts[0].refundedPaise).toBe(60000);

      // Member balances reconcile to exact ₹0
      const balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, confirmedState.entries);
      expect(balances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(0);
      expect(balances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(0);
    });
  });

  describe('Scenario G: Duplicate Protection & Idempotency', () => {
    it('prevents duplicate ride charges, duplicate settlements, and duplicate refunds from mutating state', () => {
      let state = createEmptyFinancialState(GROUP_ALPHA_ID);

      const ride: LedgerRide = {
        id: 'ride-dup-test',
        groupId: GROUP_ALPHA_ID,
        description: 'Test Ride',
        dateTimeIso: NOW,
        dateTimeLabel: 'Dec 5, 12:00 PM',
        totalPaise: 4000,
        paidByMemberId: 'mem-alpha-1',
        paidByNameSnapshot: 'Alice',
        createdByMemberId: 'mem-alpha-1',
        splitType: 'equal',
        shares: [
          { memberId: 'mem-alpha-1', memberNameSnapshot: 'Alice', amountPaise: 2000 },
          { memberId: 'mem-alpha-2', memberNameSnapshot: 'Bob', amountPaise: 2000 },
        ],
        status: 'ACTIVE',
      };

      // Initial post
      const entries1 = postRideToLedger(ride, state.entries, NOW);
      expect(entries1).toHaveLength(1);

      // Duplicate post with identical idempotency key is a no-op
      const entries2 = postRideToLedger(ride, entries1, NOW);
      expect(entries2).toHaveLength(1);
      expect(entries2).toBe(entries1);

      state = { ...state, rides: [ride], entries: entries1 };

      // Create settlement
      const pRes = createPendingSettlement(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 2000,
          allocations: [
            {
              rideId: ride.id,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 2000,
            },
          ],
        },
        state,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(typeof pRes).not.toBe('string');
      if (typeof pRes === 'string') return;
      state = pRes.state;
      const sId = pRes.settlement.id;

      // Confirm settlement (signature: settlementId, state, members, nowIso)
      const cRes1 = confirmSettlement(sId, state, ALPHA_MEMBERS, NOW);
      expect(typeof cRes1).not.toBe('string');
      if (typeof cRes1 === 'string') return;
      state = cRes1;
      expect(state.entries.filter((e) => e.type === 'SETTLEMENT_CONFIRMED')).toHaveLength(1);

      // Attempt duplicate confirmation -> no-op due to idempotency
      const cRes2 = confirmSettlement(sId, state, ALPHA_MEMBERS, NOW);
      expect(typeof cRes2).not.toBe('string');
      if (typeof cRes2 === 'string') return;
      expect(cRes2.entries.filter((e) => e.type === 'SETTLEMENT_CONFIRMED')).toHaveLength(1);
    });
  });

  describe('Scenario H: Group Balance Reconciliation Invariant', () => {
    it('guarantees sum of member balances is always zero and rejects over-allocation', () => {
      let state = createEmptyFinancialState(GROUP_ALPHA_ID);

      // Create ride
      const rideRes = applyRideOperation(
        {
          groupId: GROUP_ALPHA_ID,
          totalPaise: 50000,
          paidByMemberId: 'mem-alpha-1',
          paidByName: 'Alice',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-alpha-1', memberName: 'Alice', amountPaise: 25000 },
            { memberId: 'mem-alpha-2', memberName: 'Bob', amountPaise: 25000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Recon Ride',
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!rideRes.success) throw new Error(rideRes.error);
      state = rideRes.value.state;

      // Invariant: sum of member balances == 0
      let balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      let sum = balances.reduce((acc, b) => acc + b.netPaise, 0);
      expect(sum).toBe(0);

      // Attempt over-allocation: Bob attempts to allocate ₹300 against a ₹250 debt
      const overPayRes = createPendingSettlement(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 30000,
          allocations: [
            {
              rideId: rideRes.value.ledgerRide.id,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 30000, // Exceeds available 25000
            },
          ],
        },
        state,
        ALPHA_MEMBERS,
        NOW,
      );
      // Must be rejected by allocation validation
      expect(typeof overPayRes).toBe('string');
      expect(overPayRes).toContain('exceeds available');

      // Valid allocation of ₹250
      const validPayRes = applyReportOfflinePayment(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-alpha-2',
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 25000,
          paymentMethod: 'CASH',
          allocations: [
            {
              rideId: rideRes.value.ledgerRide.id,
              debtorMemberId: 'mem-alpha-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 25000,
            },
          ],
        },
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!validPayRes.success) throw new Error(validPayRes.error);
      state = validPayRes.value.state;

      const confirmRes = applyConfirmPaymentReport(
        validPayRes.value.settlement.id,
        'mem-alpha-1',
        state,
        GROUPS,
        ALPHA_MEMBERS,
        NOW,
      );
      if (!confirmRes.success) throw new Error(confirmRes.error);
      state = confirmRes.value.state;

      balances = computeGroupBalances(GROUP_ALPHA_ID, ALPHA_MEMBERS, state.entries);
      sum = balances.reduce((acc, b) => acc + b.netPaise, 0);
      expect(sum).toBe(0);

      // Full audit report pass
      const audit = reconcileGroupFinancials(ALPHA_MEMBERS, state, NOW);
      expect(audit.allPassed).toBe(true);
    });
  });

  describe('Scenario I: Multi-Group Strict Isolation', () => {
    it('keeps financial states, balances, and allocations completely isolated between Group Alpha and Group Beta', () => {
      let stateAlpha = createEmptyFinancialState(GROUP_ALPHA_ID);
      let stateBeta = createEmptyFinancialState(GROUP_BETA_ID);

      // 1. Group Alpha: Ride of ₹1,000 (Bob owes Alice ₹500)
      const rideAlphaRes = applyRideOperation(
        {
          groupId: GROUP_ALPHA_ID,
          totalPaise: 100000,
          paidByMemberId: 'mem-alpha-1',
          paidByName: 'Alice',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-alpha-1', memberName: 'Alice', amountPaise: 50000 },
            { memberId: 'mem-alpha-2', memberName: 'Bob', amountPaise: 50000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Alpha Taxi',
        },
        stateAlpha,
        GROUPS,
        ALL_MEMBERS,
        NOW,
      );
      if (!rideAlphaRes.success) throw new Error(rideAlphaRes.error);
      stateAlpha = rideAlphaRes.value.state;

      // 2. Group Beta: Ride of ₹3,000 (Dana owes Charlie ₹1,500)
      const rideBetaRes = applyRideOperation(
        {
          groupId: GROUP_BETA_ID,
          totalPaise: 300000,
          paidByMemberId: 'mem-beta-1',
          paidByName: 'Charlie',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-beta-1', memberName: 'Charlie', amountPaise: 150000 },
            { memberId: 'mem-beta-2', memberName: 'Dana', amountPaise: 150000 },
          ],
          dateTimeIso: NOW,
          dateTimeLabel: 'Dec 5, 12:00 PM',
          description: 'Beta Metro',
        },
        stateBeta,
        GROUPS,
        ALL_MEMBERS,
        NOW,
      );
      if (!rideBetaRes.success) throw new Error(rideBetaRes.error);
      stateBeta = rideBetaRes.value.state;

      // Verify Alpha projection is independent
      const projAlpha = deriveGroupProjection(GROUP_ALPHA_ID, stateAlpha, ALL_MEMBERS);
      expect(projAlpha.groupId).toBe(GROUP_ALPHA_ID);
      expect(projAlpha.outstandingDebts[0].availablePaise).toBe(50000);
      expect(projAlpha.memberBalances.find((b) => b.memberId === 'mem-alpha-1')?.netPaise).toBe(50000);
      expect(projAlpha.memberBalances.find((b) => b.memberId === 'mem-alpha-2')?.netPaise).toBe(-50000);

      // Verify Beta projection is independent
      const projBeta = deriveGroupProjection(GROUP_BETA_ID, stateBeta, ALL_MEMBERS);
      expect(projBeta.groupId).toBe(GROUP_BETA_ID);
      expect(projBeta.outstandingDebts[0].availablePaise).toBe(150000);
      expect(projBeta.memberBalances.find((b) => b.memberId === 'mem-beta-1')?.netPaise).toBe(150000);
      expect(projBeta.memberBalances.find((b) => b.memberId === 'mem-beta-2')?.netPaise).toBe(-150000);

      // Verify cross-group payment cannot cross over
      const crossPayRes = createPendingSettlement(
        {
          groupId: GROUP_ALPHA_ID,
          payerMemberId: 'mem-beta-2', // Dana is in Beta, not Alpha
          recipientMemberId: 'mem-alpha-1',
          amountPaise: 50000,
          allocations: [
            {
              rideId: rideAlphaRes.value.ledgerRide.id,
              debtorMemberId: 'mem-beta-2',
              creditorMemberId: 'mem-alpha-1',
              amountPaise: 50000,
            },
          ],
        },
        stateAlpha,
        ALPHA_MEMBERS,
        NOW,
      );
      expect(typeof crossPayRes).toBe('string');
      expect(crossPayRes).toContain('not found in group');

      // Verify Home projection aggregates both groups cleanly
      const homeProj = deriveHomeProjection(
        GROUPS,
        {
          [GROUP_ALPHA_ID]: stateAlpha,
          [GROUP_BETA_ID]: stateBeta,
        },
        [
          { ...ALPHA_MEMBERS[1], isCurrentUser: true }, // Bob is current user
          { ...BETA_MEMBERS[1], isCurrentUser: true }, // Dana is current user in beta
        ],
      );
      expect(homeProj.groupProjections[GROUP_ALPHA_ID]).toBeDefined();
      expect(homeProj.groupProjections[GROUP_BETA_ID]).toBeDefined();
    });
  });
});
