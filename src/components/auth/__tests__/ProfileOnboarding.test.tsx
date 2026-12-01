/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.4 — ProfileOnboarding Component Tests
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileOnboarding } from '../ProfileOnboarding';

// ---- Mocks ----------------------------------------------------------------

const mockUpdate = vi.fn();

vi.mock('../../../lib/supabase', () => ({
  supabase: {
    from: () => ({
      update: (data: unknown) => mockUpdate(data),
    }),
  },
}));

// ---- Helpers ---------------------------------------------------------------

const TEST_USER_ID = 'usr-onboard-test';

function mockUpdateChain(resultPromise: Promise<{ data: unknown; error: unknown }>) {
  const single = vi.fn().mockReturnValue(resultPromise);
  const select = vi.fn().mockReturnValue({ single });
  const eq = vi.fn().mockReturnValue({ select });
  mockUpdate.mockReturnValue({ eq });
  return { eq, select, single };
}

function renderOnboarding(onSaved = vi.fn()) {
  render(<ProfileOnboarding userId={TEST_USER_ID} onSaved={onSaved} />);
  return onSaved;
}

function fillName(value: string) {
  fireEvent.change(screen.getByLabelText(/your name/i), {
    target: { value },
  });
}

function submit() {
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}

// ---- Suite -----------------------------------------------------------------

describe('ProfileOnboarding', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders the name entry form', () => {
    renderOnboarding();
    expect(screen.getByRole('heading', { name: /call you/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/your name/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeInTheDocument();
  });

  // ── Validation ───────────────────────────────────────────────────────────

  describe('profile name validation', () => {
    it('shows error for empty name submission', async () => {
      renderOnboarding();
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/at least 2/i);
      });
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('shows error for single-character name', async () => {
      renderOnboarding();
      fillName('A');
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/at least 2/i);
      });
    });

    it('shows error for whitespace-only name', async () => {
      renderOnboarding();
      fillName('   ');
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/at least 2/i);
      });
    });

    it('rejects "Member" case-insensitively and after trimming', async () => {
      renderOnboarding();
      for (const candidate of ['Member', 'member', '  MEMBER  ']) {
        fillName(candidate);
        submit();
        await waitFor(() => {
          expect(screen.getByRole('alert')).toHaveTextContent(/instead of "Member"/i);
        });
      }
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('clears field error when user edits the input', async () => {
      renderOnboarding();
      submit();
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      fillName('A');
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });
  });

  // ── Successful save ──────────────────────────────────────────────────────

  describe('profile save', () => {
    it('calls profile update with trimmed display name, verifies affected row, and invokes onSaved', async () => {
      const { eq, select, single } = mockUpdateChain(
        Promise.resolve({ data: { id: TEST_USER_ID }, error: null }),
      );
      const onSaved = renderOnboarding();
      fillName('  Aarav Sharma  ');
      submit();
      await waitFor(() => {
        expect(mockUpdate).toHaveBeenCalledWith({ display_name: 'Aarav Sharma' });
        expect(eq).toHaveBeenCalledWith('id', TEST_USER_ID);
        expect(select).toHaveBeenCalledWith('id');
        expect(single).toHaveBeenCalledTimes(1);
        expect(onSaved).toHaveBeenCalledTimes(1);
      });
    });

    it('accepts a minimum 2-character name', async () => {
      mockUpdateChain(Promise.resolve({ data: { id: TEST_USER_ID }, error: null }));
      const onSaved = renderOnboarding();
      fillName('AB');
      submit();
      await waitFor(() => {
        expect(onSaved).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ── Profile update failure ───────────────────────────────────────────────

  describe('profile update failure', () => {
    it('shows error when profile update returns a database error', async () => {
      mockUpdateChain(Promise.resolve({ data: null, error: { message: 'DB error' } }));
      const onSaved = renderOnboarding();
      fillName('Valid Name');
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i);
        expect(onSaved).not.toHaveBeenCalled();
      });
    });

    it('does not complete onboarding when zero rows are affected (null data)', async () => {
      mockUpdateChain(Promise.resolve({ data: null, error: null }));
      const onSaved = renderOnboarding();
      fillName('Valid Name');
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i);
        expect(onSaved).not.toHaveBeenCalled();
      });
    });

    it('shows error when profile update throws a network error', async () => {
      mockUpdateChain(Promise.reject(new Error('fetch failed')));
      const onSaved = renderOnboarding();
      fillName('Valid Name');
      submit();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/network error/i);
        expect(onSaved).not.toHaveBeenCalled();
      });
    });

    it('prevents duplicate submission while saving', async () => {
      let resolveSave!: (val: { data: { id: string }; error: null }) => void;
      mockUpdateChain(
        new Promise<{ data: { id: string }; error: null }>((resolve) => {
          resolveSave = resolve;
        }),
      );
      renderOnboarding();
      fillName('Valid Name');
      const continueBtn = screen.getByRole('button', { name: /continue/i });
      fireEvent.click(continueBtn); // First submission
      fireEvent.click(continueBtn); // Second click on the (now disabled) button
      resolveSave({ data: { id: TEST_USER_ID }, error: null });
      await waitFor(() => {
        expect(mockUpdate).toHaveBeenCalledTimes(1);
      });
    });
  });
});
