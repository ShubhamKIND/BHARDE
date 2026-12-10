/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileScreen } from '../ProfileScreen';

const mockUpdate = vi.fn();
const mockEq = vi.fn();
const mockSelect = vi.fn();
const mockSingle = vi.fn();
const mockFrom = vi.fn();

vi.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

vi.mock('../PaymentDetailsSection', () => ({
  PaymentDetailsSection: () => <div data-testid="payment-details-section" />,
}));

vi.mock('../LinkedAccounts', () => ({
  LinkedAccounts: () => <div data-testid="linked-accounts-section" />,
}));

describe('FIND-10 — ProfileScreen explicit column projection', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockSingle.mockResolvedValue({
      data: {
        id: '00000000-0000-4000-8000-000000000101',
        display_name: 'Member One Updated',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z',
      },
      error: null,
    });
    mockSelect.mockReturnValue({ single: mockSingle });
    mockEq.mockReturnValue({ select: mockSelect });
    mockUpdate.mockReturnValue({ eq: mockEq });
    mockFrom.mockReturnValue({ update: mockUpdate });
  });

  it('updates display_name using explicit non-PII columns without wildcard select(*)', async () => {
    const onProfileUpdated = vi.fn();
    render(
      <ProfileScreen
        userId="00000000-0000-4000-8000-000000000101"
        profile={{
          id: '00000000-0000-4000-8000-000000000101',
          display_name: 'Member One',
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-01T00:00:00.000Z',
        }}
        onSignOut={vi.fn()}
        onProfileUpdated={onProfileUpdated}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit name/i }));
    const input = screen.getByLabelText(/new display name/i);
    fireEvent.change(input, { target: { value: '  Member One Updated  ' } });
    fireEvent.click(screen.getByRole('button', { name: /save name/i }));

    await waitFor(() => {
      expect(mockFrom).toHaveBeenCalledWith('profiles');
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          display_name: 'Member One Updated',
          updated_at: expect.any(String),
        }),
      );
      expect(mockEq).toHaveBeenCalledWith('id', '00000000-0000-4000-8000-000000000101');
      expect(mockSelect).toHaveBeenCalledWith('id, display_name, created_at, updated_at');
      expect(onProfileUpdated).toHaveBeenCalledTimes(1);
    });
  });
});
