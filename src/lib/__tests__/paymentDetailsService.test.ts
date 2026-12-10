import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabaseClient } from '../mockSupabase';

const mockFrom = vi.fn();
const mockStorageFrom = vi.fn();

vi.mock('../supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    storage: {
      from: (...args: unknown[]) => mockStorageFrom(...args),
    },
  },
}));

import {
  UPI_QR_BUCKET,
  fetchCoMemberPaymentDetails,
  fetchMyPaymentDetails,
  getPaymentQrSignedUrl,
  saveMyUpiId,
} from '../paymentDetailsService';

describe('FIND-11 — paymentDetailsService query projection, signed QR URL & error sanitization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests explicit columns (never *) for own and co-member payment details', async () => {
    const mySelect = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({
          data: {
            user_id: '00000000-0000-4000-8000-000000000101',
            upi_id: 'member-one@exampleupi',
            upi_qr_path: null,
            created_at: '2026-12-01T00:00:00.000Z',
            updated_at: '2026-12-01T00:00:00.000Z',
          },
          error: null,
        }),
      }),
    });
    const coSelect = vi.fn().mockReturnValue({
      in: vi.fn().mockResolvedValue({
        data: [
          {
            user_id: '00000000-0000-4000-8000-000000000102',
            upi_id: 'member-two@exampleupi',
            upi_qr_path: null,
          },
        ],
        error: null,
      }),
    });
    mockFrom.mockReturnValueOnce({ select: mySelect }).mockReturnValueOnce({ select: coSelect });

    const mine = await fetchMyPaymentDetails('00000000-0000-4000-8000-000000000101');
    const coMembers = await fetchCoMemberPaymentDetails([
      '00000000-0000-4000-8000-000000000102',
    ]);

    expect(mySelect).toHaveBeenCalledWith('user_id, upi_id, upi_qr_path, created_at, updated_at');
    expect(coSelect).toHaveBeenCalledWith('user_id, upi_id, upi_qr_path');
    expect(mine?.upiId).toBe('member-one@exampleupi');
    expect(coMembers['00000000-0000-4000-8000-000000000102']?.upiId).toBe(
      'member-two@exampleupi',
    );
  });

  it('throws sanitized static errors without leaking PostgREST details or storage paths', async () => {
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: null,
            error: { message: 'relation "public.user_payment_details" internal SQLSTATE 42501' },
          }),
        }),
      }),
    });

    await expect(
      fetchMyPaymentDetails('00000000-0000-4000-8000-000000000101'),
    ).rejects.toThrow('Could not load your payment details. Please try again.');

    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        }),
      }),
    });
    mockFrom.mockReturnValueOnce({
      upsert: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({
            data: null,
            error: { message: 'duplicate key constraint_secret_name' },
          }),
        }),
      }),
    });

    await expect(
      saveMyUpiId('00000000-0000-4000-8000-000000000101', 'member-one@exampleupi'),
    ).rejects.toThrow('Could not save your UPI ID. Please try again.');

    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        in: vi.fn().mockResolvedValue({
          data: null,
          error: { message: 'PostgREST internal JWT secret detail' },
        }),
      }),
    });

    await expect(
      fetchCoMemberPaymentDetails(['00000000-0000-4000-8000-000000000102']),
    ).rejects.toThrow('Could not load recipient payment details. Please try again.');
  });

  it('requests 3600s signed URLs and fails closed to null when storage errors', async () => {
    const mockCreateSignedUrl = vi
      .fn()
      .mockResolvedValueOnce({
        data: { signedUrl: 'https://storage.example.test/signed-qr?token=synthetic' },
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'Internal storage path leak' },
      });

    mockStorageFrom.mockReturnValue({ createSignedUrl: mockCreateSignedUrl });

    const okUrl = await getPaymentQrSignedUrl('00000000-0000-4000-8000-000000000102/qr-fixture.png');
    expect(mockStorageFrom).toHaveBeenCalledWith(UPI_QR_BUCKET);
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000102/qr-fixture.png',
      3600,
    );
    expect(okUrl).toBe('https://storage.example.test/signed-qr?token=synthetic');

    const failedUrl = await getPaymentQrSignedUrl(
      '00000000-0000-4000-8000-000000000102/qr-fixture.png',
    );
    expect(failedUrl).toBeNull();
  });

  it('enforces removed-member isolation in mockSupabase for user_payment_details and QR storage', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000101';
    const removedMemberId = '00000000-0000-4000-8000-000000000102';
    const groupId = '00000000-0000-4000-8000-000000000301';
    const qrPath = `${ownerId}/qr-fixture.png`;
    const now = '2026-12-01T00:00:00.000Z';

    const store = new Map<string, string>();
    store.set(
      'bharde_mock_supabase_state_v1',
      JSON.stringify({
        currentUserId: removedMemberId,
        profiles: [
          {
            id: ownerId,
            display_name: 'Member One',
            phone: null,
            avatar_url: null,
            created_at: now,
            updated_at: now,
          },
          {
            id: removedMemberId,
            display_name: 'Member Two',
            phone: null,
            avatar_url: null,
            created_at: now,
            updated_at: now,
          },
        ],
        groups: [
          {
            id: groupId,
            name: 'Sample Commuter Group',
            description: null,
            created_by: ownerId,
            created_at: now,
            updated_at: now,
          },
        ],
        group_members: [
          {
            id: '00000000-0000-4000-8000-000000000201',
            group_id: groupId,
            user_id: ownerId,
            display_name: 'Member One',
            display_name_override: null,
            role: 'ADMIN',
            joined_at: now,
            left_at: null,
          },
          {
            id: '00000000-0000-4000-8000-000000000202',
            group_id: groupId,
            user_id: removedMemberId,
            display_name: 'Member Two',
            display_name_override: null,
            role: 'MEMBER',
            joined_at: now,
            left_at: '2026-12-02T00:00:00.000Z',
          },
        ],
        user_payment_details: [
          {
            user_id: ownerId,
            upi_id: 'member-one@exampleupi',
            upi_qr_path: qrPath,
            created_at: now,
            updated_at: now,
          },
        ],
        upiQrDataUrls: {
          [qrPath]: 'data:image/png;base64,iVBORw0KGgo=',
        },
      }),
    );

    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, val);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    });

    const mockClient = createMockSupabaseClient();

    const { data: detailsRows } = await mockClient
      .from('user_payment_details')
      .select('user_id, upi_id, upi_qr_path')
      .in('user_id', [ownerId]);
    expect(detailsRows).toEqual([]);

    const signedResult = await mockClient.storage
      .from(UPI_QR_BUCKET)
      .createSignedUrl(qrPath, 3600);
    expect(signedResult.data).toBeNull();
    expect(signedResult.error?.message).toBe('STORAGE_FORBIDDEN');

    vi.unstubAllGlobals();
  });
});
