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
  removeMyUpiQr,
  saveMyUpiId,
  uploadMyUpiQr,
} from '../paymentDetailsService';
import QRCode from 'qrcode';
import type { QrImageDecoderFn } from '../../utils/qrSecurity';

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

  it('requests 300s short-lived signed URLs and fails closed to null when storage errors', async () => {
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
      300,
    );
    expect(okUrl).toBe('https://storage.example.test/signed-qr?token=synthetic');

    const failedUrl = await getPaymentQrSignedUrl(
      '00000000-0000-4000-8000-000000000102/qr-fixture.png',
    );
    expect(failedUrl).toBeNull();
  });

  it('enforces direct-debt eligibility, unrelated co-member isolation, and removed-member isolation in mockSupabase', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000101';
    const eligiblePayerId = '00000000-0000-4000-8000-000000000102';
    const unrelatedCoMemberId = '00000000-0000-4000-8000-000000000103';
    const removedMemberId = '00000000-0000-4000-8000-000000000104';
    const outsiderId = '00000000-0000-4000-8000-000000000105';
    const groupId = '00000000-0000-4000-8000-000000000301';
    const rideId = '00000000-0000-4000-8000-000000000401';
    const qrPath = `${ownerId}/f47ac10b-58cc-4372-a567-0e02b2c3d479.png`;
    const now = '2026-12-01T00:00:00.000Z';

    const makeStateJson = (currentUserId: string) =>
      JSON.stringify({
        currentUserId,
        profiles: [
          { id: ownerId, display_name: 'Owner', phone: null, avatar_url: null, created_at: now, updated_at: now },
          { id: eligiblePayerId, display_name: 'Payer', phone: null, avatar_url: null, created_at: now, updated_at: now },
          { id: unrelatedCoMemberId, display_name: 'CoMember', phone: null, avatar_url: null, created_at: now, updated_at: now },
          { id: removedMemberId, display_name: 'Removed', phone: null, avatar_url: null, created_at: now, updated_at: now },
          { id: outsiderId, display_name: 'Outsider', phone: null, avatar_url: null, created_at: now, updated_at: now },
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
            display_name: 'Owner',
            display_name_override: null,
            role: 'ADMIN',
            joined_at: now,
            left_at: null,
          },
          {
            id: '00000000-0000-4000-8000-000000000202',
            group_id: groupId,
            user_id: eligiblePayerId,
            display_name: 'Payer',
            display_name_override: null,
            role: 'MEMBER',
            joined_at: now,
            left_at: null,
          },
          {
            id: '00000000-0000-4000-8000-000000000203',
            group_id: groupId,
            user_id: unrelatedCoMemberId,
            display_name: 'CoMember',
            display_name_override: null,
            role: 'MEMBER',
            joined_at: now,
            left_at: null,
          },
          {
            id: '00000000-0000-4000-8000-000000000204',
            group_id: groupId,
            user_id: removedMemberId,
            display_name: 'Removed',
            display_name_override: null,
            role: 'MEMBER',
            joined_at: now,
            left_at: '2026-12-02T00:00:00.000Z',
          },
        ],
        rides: [
          {
            id: rideId,
            group_id: groupId,
            paid_by_member_id: '00000000-0000-4000-8000-000000000201',
            paid_by_name_snapshot: 'Owner',
            description: 'Campus Ride',
            total_paise: 10000,
            split_type: 'equal',
            status: 'ACTIVE',
            ride_at: now,
            created_at: now,
            cancelled_at: null,
          },
        ],
        ride_shares: [
          {
            id: 'share-payer',
            group_id: groupId,
            ride_id: rideId,
            member_id: '00000000-0000-4000-8000-000000000202',
            member_name_snapshot: 'Payer',
            amount_paise: 5000,
            created_at: now,
          },
        ],
        settlement_allocations: [],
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
      });

    const store = new Map<string, string>();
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

    const { resetMockSupabaseState } = await import('../mockSupabase');

    // 1. Authorized direct-debt payer CAN access UPI details and QR signed URL
    resetMockSupabaseState(JSON.parse(makeStateJson(eligiblePayerId)));
    const payerClient = createMockSupabaseClient();
    const { data: payerRows } = await payerClient
      .from('user_payment_details')
      .select('user_id, upi_id, upi_qr_path')
      .in('user_id', [ownerId]);
    expect(payerRows).toHaveLength(1);
    const payerSigned = await payerClient.storage.from(UPI_QR_BUCKET).createSignedUrl(qrPath, 300);
    expect(payerSigned.error).toBeNull();
    expect(payerSigned.data?.signedUrl).toBe('data:image/png;base64,iVBORw0KGgo=');

    // 2. Unrelated active co-member (zero direct debt) is DENIED
    resetMockSupabaseState(JSON.parse(makeStateJson(unrelatedCoMemberId)));
    const coMemberClient = createMockSupabaseClient();
    const { data: coMemberRows } = await coMemberClient
      .from('user_payment_details')
      .select('user_id, upi_id, upi_qr_path')
      .in('user_id', [ownerId]);
    expect(coMemberRows).toEqual([]);
    const coMemberSigned = await coMemberClient.storage.from(UPI_QR_BUCKET).createSignedUrl(qrPath, 300);
    expect(coMemberSigned.data).toBeNull();
    expect(coMemberSigned.error?.message).toBe('STORAGE_FORBIDDEN');

    // 3. Removed member & outsider are DENIED
    for (const deniedId of [removedMemberId, outsiderId]) {
      resetMockSupabaseState(JSON.parse(makeStateJson(deniedId)));
      const deniedClient = createMockSupabaseClient();
      const { data: detailsRows } = await deniedClient
        .from('user_payment_details')
        .select('user_id, upi_id, upi_qr_path')
        .in('user_id', [ownerId]);
      expect(detailsRows).toEqual([]);

      const signedResult = await deniedClient.storage
        .from(UPI_QR_BUCKET)
        .createSignedUrl(qrPath, 300);
      expect(signedResult.data).toBeNull();
      expect(signedResult.error?.message).toBe('STORAGE_FORBIDDEN');
    }

    vi.unstubAllGlobals();
  });

  it('uploads sanitized QR under unpredictable UUID path, replaces previous QR, cleans orphans on DB failure, and deletes on removeMyUpiQr', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000101';
    const upiPayload = 'upi://pay?pa=member-one@exampleupi&pn=Member%20One&cu=INR';
    const qrPngNodeBuf = await QRCode.toBuffer(upiPayload, { type: 'png', width: 200 });
    const qrPngArrayBuf = new ArrayBuffer(qrPngNodeBuf.byteLength);
    new Uint8Array(qrPngArrayBuf).set(qrPngNodeBuf);

    const qrMatrix = QRCode.create(upiPayload, { errorCorrectionLevel: 'M' });
    const modSize = 6;
    const margin = 4;
    const dim = (qrMatrix.modules.size + margin * 2) * modSize;
    const rgba = new Uint8ClampedArray(dim * dim * 4);
    for (let y = 0; y < dim; y += 1) {
      const my = Math.floor(y / modSize) - margin;
      for (let x = 0; x < dim; x += 1) {
        const mx = Math.floor(x / modSize) - margin;
        const dark =
          mx >= 0 && my >= 0 && mx < qrMatrix.modules.size && my < qrMatrix.modules.size &&
          Boolean(qrMatrix.modules.get(my, mx));
        const val = dark ? 0 : 255;
        const idx = (y * dim + x) * 4;
        rgba[idx] = val;
        rgba[idx + 1] = val;
        rgba[idx + 2] = val;
        rgba[idx + 3] = 255;
      }
    }

    const customDecoder: QrImageDecoderFn = async () => ({
      data: rgba,
      width: dim,
      height: dim,
      reencode: async () => new Blob([qrPngArrayBuf], { type: 'image/png' }),
    });

    const mockUpload = vi.fn().mockResolvedValue({ error: null });
    const mockRemove = vi.fn().mockResolvedValue({ error: null });
    const mockCreateSignedUrl = vi.fn().mockResolvedValue({
      data: { signedUrl: 'https://storage.example.test/signed-qr?token=new' },
      error: null,
    });
    mockStorageFrom.mockReturnValue({
      upload: mockUpload,
      remove: mockRemove,
      createSignedUrl: mockCreateSignedUrl,
    });

    // Existing row fetch before upsert, then upsert, then old QR cleanup
    mockFrom
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                user_id: ownerId,
                upi_id: 'member-one@exampleupi',
                upi_qr_path: `${ownerId}/old-qr.png`,
                created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        upsert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: {
                user_id: ownerId,
                upi_id: 'member-one@exampleupi',
                upi_qr_path: `${ownerId}/new-uuid.png`,
                created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });

    // Even if original filename has path-like text, uploaded path ignores it completely
    const userFile = new File([qrPngArrayBuf], 'user-chosen-name.png', { type: 'image/png' });
    const uploaded = await uploadMyUpiQr(ownerId, userFile, `${ownerId}/old-qr.png`, customDecoder);

    expect(mockUpload).toHaveBeenCalledTimes(1);
    const [uploadedPath, uploadedBlob, uploadOpts] = mockUpload.mock.calls[0];
    expect(uploadedPath).toMatch(
      new RegExp(`^${ownerId}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.png$`),
    );
    expect(uploadedPath).not.toContain('user-chosen-name');
    expect(uploadedBlob).toBeInstanceOf(Blob);
    expect(uploadOpts).toEqual({ contentType: 'image/png', upsert: false });
    expect(mockRemove).toHaveBeenCalledWith([`${ownerId}/old-qr.png`]);
    expect(uploaded.signedUrl).toBe('https://storage.example.test/signed-qr?token=new');

    // Removal updates DB to null upi_qr_path and removes object from Storage
    mockFrom
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                user_id: ownerId,
                upi_id: 'member-one@exampleupi',
                upi_qr_path: uploadedPath,
                created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: {
                  user_id: ownerId,
                  upi_id: 'member-one@exampleupi',
                  upi_qr_path: null,
                  created_at: '2026-12-01T00:00:00.000Z',
                  updated_at: '2026-12-01T00:00:00.000Z',
                },
                error: null,
              }),
            }),
          }),
        }),
      });

    await removeMyUpiQr(ownerId, uploadedPath);
    expect(mockRemove).toHaveBeenLastCalledWith([uploadedPath]);

    // DB failure during upload removes newly uploaded storage object (orphan cleanup)
    mockFrom
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        upsert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({
              data: null,
              error: { message: 'db write failure' },
            }),
          }),
        }),
      });

    await expect(uploadMyUpiQr(ownerId, userFile, null, customDecoder)).rejects.toThrow(
      'Could not save QR code details. Please try again.',
    );
    const secondUploadedPath = mockUpload.mock.calls[1][0];
    expect(mockRemove).toHaveBeenLastCalledWith([secondUploadedPath]);
  });
});
