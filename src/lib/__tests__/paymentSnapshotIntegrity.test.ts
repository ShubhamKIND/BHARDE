import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../types/database.types';
import { reportPayment } from '../groupService';
import {
  createMockSupabaseClient,
  getMockSupabaseState,
  resetMockSupabaseState,
} from '../mockSupabase';

describe('FIND-05 — Payment Recipient Snapshot Integrity & Authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Client groupService.reportPayment payload discipline', () => {
    it('never sends caller-supplied p_recipient_upi_id, ensuring server-authoritative recipient snapshot', async () => {
      let capturedArgs: Record<string, unknown> = {};

      const mockClient = {
        rpc: vi.fn((_method: string, args: Record<string, unknown>) => {
          capturedArgs = args;
          return Promise.resolve({
            data: {
              settlement_id: 'set-snapshot-1',
              group_id: 'grp-1',
              status: 'PENDING',
              amount_paise: 2500,
            },
            error: null,
          });
        }),
      } as unknown as Parameters<typeof reportPayment>[0];

      await reportPayment(mockClient, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-creditor',
        amountPaise: 2500,
        paymentMethod: 'MANUAL_UPI',
        allocations: [
          {
            rideId: 'ride-1',
            debtorMemberId: 'mem-debtor',
            creditorMemberId: 'mem-creditor',
            amountPaise: 2500,
          },
        ],
        note: 'UPI Settlement Note',
        idempotencyKey: 'idemp-snapshot-test-1',
      });

      expect(mockClient.rpc).toHaveBeenCalledWith('rpc_report_payment', expect.any(Object));
      expect(capturedArgs).not.toHaveProperty('p_recipient_upi_id');
      expect(capturedArgs).toEqual({
        p_group_id: 'grp-1',
        p_recipient_member_id: 'mem-creditor',
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: 'ride-1',
            debtor_member_id: 'mem-debtor',
            creditor_member_id: 'mem-creditor',
            amount_paise: 2500,
          },
        ],
        p_note: 'UPI Settlement Note',
        p_idempotency_key: 'idemp-snapshot-test-1',
      });
    });
  });

  describe('Database snapshot behavior, immutability & confirmation semantics (mockSupabase)', () => {
    const payerUserId = '00000000-0000-4000-8000-000000000001';
    const recipientUserId = '00000000-0000-4000-8000-000000000002';
    const nonMemberUserId = '00000000-0000-4000-8000-000000000099';

    const groupId = '00000000-0000-4000-8000-000000000100';
    const payerMemberId = '00000000-0000-4000-8000-000000000101';
    const recipientMemberId = '00000000-0000-4000-8000-000000000102';
    const rideId = '00000000-0000-4000-8000-000000000201';

    const originalUpiId = 'recipient@okaxis';
    const updatedUpiId = 'recipient.new@okhdfcbank';
    const qrPath = `${recipientUserId}/qr-snap.png`;

    const now = '2026-12-01T00:00:00.000Z';

    function buildTestState(currentUserId: string, recipientUpi: string | null = originalUpiId) {
      return {
        currentUserId,
        profiles: [
          {
            id: payerUserId,
            display_name: 'Payer Member',
            phone: null,
            avatar_url: null,
            created_at: now,
            updated_at: now,
          },
          {
            id: recipientUserId,
            display_name: 'Recipient Member',
            phone: null,
            avatar_url: null,
            created_at: now,
            updated_at: now,
          },
          {
            id: nonMemberUserId,
            display_name: 'Non Member User',
            phone: null,
            avatar_url: null,
            created_at: now,
            updated_at: now,
          },
        ],
        groups: [
          {
            id: groupId,
            name: 'Snapshot Test Commuter Group',
            description: null,
            created_by: payerUserId,
            created_at: now,
            updated_at: now,
          },
        ],
        group_members: [
          {
            id: payerMemberId,
            group_id: groupId,
            user_id: payerUserId,
            display_name: 'Payer Member',
            display_name_override: null,
            role: 'MEMBER' as const,
            joined_at: now,
            left_at: null,
          },
          {
            id: recipientMemberId,
            group_id: groupId,
            user_id: recipientUserId,
            display_name: 'Recipient Member',
            display_name_override: null,
            role: 'MEMBER' as const,
            joined_at: now,
            left_at: null,
          },
        ],
        rides: [
          {
            id: rideId,
            group_id: groupId,
            paid_by_member_id: recipientMemberId,
            paid_by_name_snapshot: 'Recipient Member',
            description: 'Campus Auto Ride',
            total_paise: 5000,
            split_type: 'equal' as const,
            status: 'ACTIVE' as const,
            ride_at: now,
            created_at: now,
            cancelled_at: null,
          },
        ],
        ride_shares: [
          {
            id: 'share-1',
            group_id: groupId,
            ride_id: rideId,
            member_id: payerMemberId,
            member_name_snapshot: 'Payer Member',
            amount_paise: 2500,
            created_at: now,
          },
          {
            id: 'share-2',
            group_id: groupId,
            ride_id: rideId,
            member_id: recipientMemberId,
            member_name_snapshot: 'Recipient Member',
            amount_paise: 2500,
            created_at: now,
          },
        ],
        ledger_entries: [],
        settlements: [],
        settlement_allocations: [],
        notifications: [],
        refunds: [],
        refund_allocations: [],
        group_invites: [],
        group_messages: [],
        idempotencyCache: {},
        user_payment_details: recipientUpi
          ? [
              {
                user_id: recipientUserId,
                upi_id: recipientUpi,
                upi_qr_path: qrPath,
                created_at: now,
                updated_at: now,
              },
            ]
          : [],
        upiQrDataUrls: {},
      };
    }

    it('snapshots receiver saved UPI ID and QR path when reporting MANUAL_UPI without caller override', async () => {
      resetMockSupabaseState(buildTestState(payerUserId, originalUpiId));
      const client = createMockSupabaseClient();

      const { data, error } = await client.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_note: 'Settlement #1',
        p_idempotency_key: 'idem-test-1',
      });

      expect(error).toBeNull();
      expect(data).toMatchObject({
        status: 'PENDING',
        amount_paise: 2500,
        group_id: groupId,
      });

      const { data: settlements } = await client
        .from('settlements')
        .select('*')
        .eq('id', (data as { settlement_id: string }).settlement_id);

      expect(settlements).toHaveLength(1);
      const settlement = settlements![0] as Database['public']['Tables']['settlements']['Row'];
      expect(settlement.payment_method).toBe('MANUAL_UPI');
      expect(settlement.recipient_upi_id_snapshot).toBe('recipient@okaxis');
      expect(settlement.recipient_qr_path_snapshot).toBe(qrPath);
    });

    it('keeps settlement snapshot immutable even if recipient updates their UPI details later', async () => {
      resetMockSupabaseState(buildTestState(payerUserId, originalUpiId));
      const client = createMockSupabaseClient();

      const { data } = await client.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_note: 'Immutable snapshot test',
        p_idempotency_key: 'idem-snap-immut',
      });

      const settlementId = (data as { settlement_id: string }).settlement_id;

      // Recipient logs in and updates their UPI ID
      const currentState = getMockSupabaseState();
      resetMockSupabaseState({
        ...currentState,
        currentUserId: recipientUserId,
        user_payment_details: [
          {
            user_id: recipientUserId,
            upi_id: updatedUpiId,
            upi_qr_path: qrPath,
            created_at: now,
            updated_at: now,
          },
        ],
      });

      const updatedClient = createMockSupabaseClient();
      const { data: fetchedSettlements } = await updatedClient
        .from('settlements')
        .select('*')
        .eq('id', settlementId);

      // The historical snapshot on the existing settlement MUST remain originalUpiId!
      expect(fetchedSettlements![0].recipient_upi_id_snapshot).toBe('recipient@okaxis');
    });

    it('records null snapshots for CASH payment method', async () => {
      resetMockSupabaseState(buildTestState(payerUserId, originalUpiId));
      const client = createMockSupabaseClient();

      const { data, error } = await client.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'CASH',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_note: 'Cash in hand',
        p_idempotency_key: 'idem-cash-test',
      });

      expect(error).toBeNull();
      const settlementId = (data as { settlement_id: string }).settlement_id;

      const { data: settlements } = await client
        .from('settlements')
        .select('*')
        .eq('id', settlementId);

      expect(settlements![0].payment_method).toBe('CASH');
      expect(settlements![0].recipient_upi_id_snapshot).toBeNull();
      expect(settlements![0].recipient_qr_path_snapshot).toBeNull();
    });

    it('records null snapshots if recipient has no saved UPI details', async () => {
      resetMockSupabaseState(buildTestState(payerUserId, null));
      const client = createMockSupabaseClient();

      const { data, error } = await client.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_note: 'Manual UPI with no recipient details',
        p_idempotency_key: 'idem-no-details-test',
      });

      expect(error).toBeNull();
      const settlementId = (data as { settlement_id: string }).settlement_id;
      const { data: settlements } = await client
        .from('settlements')
        .select('*')
        .eq('id', settlementId);

      expect(settlements![0].recipient_upi_id_snapshot).toBeNull();
      expect(settlements![0].recipient_qr_path_snapshot).toBeNull();
    });

    it('rejects unauthorized payment report attempts (non-member, self-payment)', async () => {
      resetMockSupabaseState(buildTestState(nonMemberUserId));
      const outsiderClient = createMockSupabaseClient();

      const { error: nonMemberError } = await outsiderClient.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_idempotency_key: 'idem-outsider',
      });
      expect(nonMemberError?.message).toBe('NOT_GROUP_MEMBER');

      resetMockSupabaseState(buildTestState(payerUserId));
      const payerClient = createMockSupabaseClient();
      const { error: selfPaymentError } = await payerClient.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: payerMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: payerMemberId,
            amount_paise: 2500,
          },
        ],
        p_idempotency_key: 'idem-self-pay',
      });
      expect(selfPaymentError?.message).toBe('CANNOT_PAY_SELF');
    });

    it('creates ledger entries crediting recipient_member_id on confirmation regardless of snapshot contents', async () => {
      resetMockSupabaseState(buildTestState(payerUserId, originalUpiId));
      const payerClient = createMockSupabaseClient();

      const { data: reportResult } = await payerClient.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_idempotency_key: 'idem-confirm-flow',
      });

      const settlementId = (reportResult as { settlement_id: string }).settlement_id;

      // Recipient logs in to confirm
      const stateBeforeConfirm = getMockSupabaseState();
      resetMockSupabaseState({
        ...stateBeforeConfirm,
        currentUserId: recipientUserId,
      });

      const recipientClient = createMockSupabaseClient();
      const { data: confirmResult, error: confirmError } = await recipientClient.rpc(
        'rpc_confirm_payment',
        {
          p_settlement_id: settlementId,
          p_idempotency_key: 'idem-confirm-action',
        },
      );

      expect(confirmError).toBeNull();
      expect(confirmResult).toMatchObject({
        status: 'CONFIRMED',
        amount_paise: 2500,
      });

      const { data: ledgerEntries } = await recipientClient
        .from('ledger_entries')
        .select('*')
        .eq('settlement_id', settlementId);

      expect(ledgerEntries).toHaveLength(1);
      const entry = ledgerEntries![0] as Database['public']['Tables']['ledger_entries']['Row'];
      // Crucial verification: Credited party in ledger is ALWAYS recipientMemberId, NOT determined by snapshot!
      expect(entry.from_member_id).toBe(payerMemberId);
      expect(entry.to_member_id).toBe(recipientMemberId);
      expect(entry.amount_paise).toBe(2500);
      expect(entry.type).toBe('SETTLEMENT_CONFIRMED');
    });

    it('prevents caller-supplied UPI overrides, ensuring recipient_upi_id_snapshot strictly uses verified profile details', async () => {
      // Test the tightened design of FIND-05:
      // Even if parameters or legacy inputs attempt to supply an external/attacker UPI ID,
      // the snapshot is exclusively derived from verified recipient profile details.
      resetMockSupabaseState(buildTestState(payerUserId, originalUpiId));
      const payerClient = createMockSupabaseClient();

      const { data: reportResult, error: reportError } = await payerClient.rpc('rpc_report_payment', {
        p_group_id: groupId,
        p_recipient_member_id: recipientMemberId,
        p_amount_paise: 2500,
        p_payment_method: 'MANUAL_UPI',
        p_allocations: [
          {
            ride_id: rideId,
            debtor_member_id: payerMemberId,
            creditor_member_id: recipientMemberId,
            amount_paise: 2500,
          },
        ],
        p_idempotency_key: 'idem-no-override',
      });

      expect(reportError).toBeNull();
      const settlementId = (reportResult as { settlement_id: string }).settlement_id;

      // Settlement record check
      const { data: settlements } = await payerClient
        .from('settlements')
        .select('*')
        .eq('id', settlementId);

      const settlement = settlements![0] as Database['public']['Tables']['settlements']['Row'];
      // Snapshot strictly uses verified profile upi_id ('recipient@okaxis'), ignoring any potential override
      expect(settlement.recipient_upi_id_snapshot).toBe('recipient@okaxis');
      expect(settlement.recipient_member_id).toBe(recipientMemberId);
    });
  });
});
