// @vitest-environment jsdom

/**
 * BHARDE Phase 5.5.4 — HomeScreen Join Group Form Tests
 *
 * Covers:
 *  1. Opening the Join Group modal
 *  2. Client-side validation (empty/whitespace invite code)
 *  3. Disabled button / loading state during async submit
 *  4. Lowercase hexadecimal invite code preservation (no forced uppercase)
 *  5. Idempotency key is stable across retries of unchanged input
 *  6. Idempotency key regenerates when user edits input after an error
 *  7. Success state displayed after joining
 *  8. onJoinGroup is called with correct args
 *  9. Error is displayed when onJoinGroup throws
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeScreen } from '../HomeScreen';
import type { HomeScreenProps } from '../HomeScreen';
import type { HomeProjection } from '../../utils/projections';

afterEach(cleanup);

const EMPTY_PROJECTION: HomeProjection = {
  totalYouOwePaise: 0,
  totalYouGetPaise: 0,
  oweGroupCount: 0,
  getGroupCount: 0,
  groupProjections: {},
};

function baseProps(overrides: Partial<HomeScreenProps> = {}): HomeScreenProps {
  return {
    groups: [],
    activities: [],
    homeProjection: EMPTY_PROJECTION,
    notifications: [],
    currentUserMemberIdsByGroup: {},
    onSelectGroup: vi.fn(),
    ...overrides,
  };
}

/** Opens the Join Group modal and returns {user, dialog}. */
async function openJoinModal(overrides: Partial<HomeScreenProps> = {}) {
  const user = userEvent.setup();
  render(<HomeScreen {...baseProps(overrides)} />);
  // The page-level button is the one NOT in a dialog
  await user.click(screen.getByRole('button', { name: /join group/i }));
  const dialog = screen.getByRole('dialog');
  return { user, dialog };
}

describe('HomeScreen — Join Group modal', () => {
  it('opens the Join Group modal when button is clicked', async () => {
    const { dialog } = await openJoinModal();
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/invite code/i)).toBeInTheDocument();
  });

  it('shows validation error when code is empty on submit', async () => {
    const { user, dialog } = await openJoinModal();
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/enter a valid invite code/i);
  });

  it('shows validation error when code is only whitespace', async () => {
    const { user, dialog } = await openJoinModal();
    await user.type(within(dialog).getByLabelText(/invite code/i), '   ');
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/enter a valid invite code/i);
  });

  it('preserves lowercase hex code and trims whitespace when calling onJoinGroup', async () => {
    const onJoinGroup = vi.fn().mockResolvedValue({
      groupId: 'grp-joined-1',
      memberId: 'mem-1',
      role: 'MEMBER',
      status: 'JOINED',
    });
    const { user, dialog } = await openJoinModal({ onJoinGroup });
    const hexCode = '4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b';
    await user.type(within(dialog).getByLabelText(/invite code/i), `  ${hexCode}  `);
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));

    await waitFor(() => expect(onJoinGroup).toHaveBeenCalledTimes(1));
    const [code] = onJoinGroup.mock.calls[0] as [string, string];
    expect(code).toBe(hexCode);
  });

  it('shows success state after successful join', async () => {
    const onJoinGroup = vi.fn().mockResolvedValue({
      groupId: 'grp-joined-1',
      memberId: 'mem-1',
      role: 'MEMBER',
      status: 'JOINED',
    });
    const { user, dialog } = await openJoinModal({ onJoinGroup });
    await user.type(within(dialog).getByLabelText(/invite code/i), 'valid-invite-code');
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));

    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(/joined group successfully/i),
    );
    expect(within(dialog).getByRole('status')).toHaveTextContent(/you are now a member/i);
  });

  it('shows error from onJoinGroup and preserves idempotency key for retry', async () => {
    const onJoinGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error('This invite code has expired.'))
      .mockResolvedValueOnce({
        groupId: 'grp-joined-1',
        memberId: 'mem-1',
        role: 'MEMBER',
        status: 'JOINED',
      });

    const { user, dialog } = await openJoinModal({ onJoinGroup });
    await user.type(within(dialog).getByLabelText(/invite code/i), 'expired-code');

    // First submit — fails
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/this invite code has expired/i),
    );

    const firstKey = (onJoinGroup.mock.calls[0] as [string, string])[1];

    // Second submit (retry without editing code) — should reuse the same key
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    await waitFor(() => expect(onJoinGroup).toHaveBeenCalledTimes(2));

    const secondKey = (onJoinGroup.mock.calls[1] as [string, string])[1];
    expect(secondKey).toBe(firstKey);
  });

  it('regenerates idempotency key when user edits code after an error', async () => {
    const onJoinGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error('Invalid invite code.'))
      .mockResolvedValueOnce({
        groupId: 'grp-joined-1',
        memberId: 'mem-1',
        role: 'MEMBER',
        status: 'JOINED',
      });

    const { user, dialog } = await openJoinModal({ onJoinGroup });
    await user.type(within(dialog).getByLabelText(/invite code/i), 'wrong-code');

    // First submit — fails
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/invalid invite code/i),
    );

    const firstKey = (onJoinGroup.mock.calls[0] as [string, string])[1];

    // User types a new code — key should regenerate
    await user.clear(within(dialog).getByLabelText(/invite code/i));
    await user.type(within(dialog).getByLabelText(/invite code/i), 'correct-code');

    // Second submit — uses fresh key
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));
    await waitFor(() => expect(onJoinGroup).toHaveBeenCalledTimes(2));

    const secondKey = (onJoinGroup.mock.calls[1] as [string, string])[1];
    expect(secondKey).not.toBe(firstKey);
  });

  it('disables submit button and input while in-flight', async () => {
    let resolvePromise: (val: unknown) => void = () => {};
    const pendingPromise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    const onJoinGroup = vi.fn().mockReturnValue(pendingPromise);

    const { user, dialog } = await openJoinModal({ onJoinGroup });
    const input = within(dialog).getByLabelText(/invite code/i);
    const submitBtn = within(dialog).getByRole('button', { name: /join group/i });

    await user.type(input, 'my-invite-code');
    await user.click(submitBtn);

    // In flight
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveTextContent(/joining\.\.\./i);
    expect(input).toBeDisabled();

    // Resolve
    resolvePromise({
      groupId: 'grp-joined-1',
      memberId: 'mem-1',
      role: 'MEMBER',
      status: 'JOINED',
    });

    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(/joined group successfully/i),
    );
  });
});
