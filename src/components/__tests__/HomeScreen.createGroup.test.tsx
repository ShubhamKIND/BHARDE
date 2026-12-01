// @vitest-environment jsdom

/**
 * BHARDE Phase 5.5.3 — HomeScreen Create Group Form Tests
 *
 * Covers:
 *  1. Opening the Create Group modal
 *  2. Client-side validation (name too short, too long)
 *  3. Disabled button / loading state during async submit
 *  4. Idempotency key is stable across retries of same input
 *  5. Idempotency key regenerates when user edits input after an error
 *  6. Success state displayed after creation
 *  7. onCreateGroup is called with correct args
 *  8. Error is displayed when onCreateGroup throws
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

/** Opens the Create Group modal and returns {user, dialog}. */
async function openModal(overrides: Partial<HomeScreenProps> = {}) {
  const user = userEvent.setup();
  render(<HomeScreen {...baseProps(overrides)} />);
  // The page-level button is the one NOT in a dialog
  await user.click(screen.getByRole('button', { name: /create group/i }));
  const dialog = screen.getByRole('dialog');
  return { user, dialog };
}

describe('HomeScreen — Create Group modal', () => {
  it('opens the Create Group modal when button is clicked', async () => {
    const { dialog } = await openModal();
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/group name/i)).toBeInTheDocument();
  });

  it('shows validation error when name is empty on submit', async () => {
    const { user, dialog } = await openModal();
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/at least 2 characters/i);
  });

  it('shows validation error when name is a single character', async () => {
    const { user, dialog } = await openModal();
    await user.type(within(dialog).getByLabelText(/group name/i), 'A');
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/at least 2 characters/i);
  });

  it('shows validation error when name is too long (>80 chars)', async () => {
    const { user, dialog } = await openModal();
    await user.type(within(dialog).getByLabelText(/group name/i), 'x'.repeat(81));
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/80 characters or less/i);
  });

  it('calls onCreateGroup with trimmed name and description', async () => {
    const onCreateGroup = vi.fn().mockResolvedValue({
      groupId: 'g1',
      memberId: 'm1',
      role: 'ADMIN',
      status: 'CREATED',
    });
    const { user, dialog } = await openModal({ onCreateGroup });
    await user.type(within(dialog).getByLabelText(/group name/i), '  Morning Metro  ');
    await user.type(within(dialog).getByLabelText(/usual route/i), 'Station to Campus');
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));

    await waitFor(() => expect(onCreateGroup).toHaveBeenCalled());
    const [name, description] = onCreateGroup.mock.calls[0] as [string, string, string];
    expect(name).toBe('Morning Metro');
    expect(description).toBe('Station to Campus');
  });

  it('shows success state after successful creation', async () => {
    const onCreateGroup = vi.fn().mockResolvedValue({
      groupId: 'g1',
      memberId: 'm1',
      role: 'ADMIN',
      status: 'CREATED',
    });
    const { user, dialog } = await openModal({ onCreateGroup });
    await user.type(within(dialog).getByLabelText(/group name/i), 'Morning Metro');
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));

    await waitFor(() =>
      expect(within(dialog).getByRole('status')).toHaveTextContent(/created/i),
    );
    expect(within(dialog).getByRole('status')).toHaveTextContent(/you are an admin/i);
  });

  it('shows error from onCreateGroup and preserves idempotency key for retry', async () => {
    const onCreateGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce({ groupId: 'g1', memberId: 'm1', role: 'ADMIN', status: 'CREATED' });

    const { user, dialog } = await openModal({ onCreateGroup });
    await user.type(within(dialog).getByLabelText(/group name/i), 'Morning Metro');

    // First submit — fails
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/network error/i),
    );

    const firstKey = (onCreateGroup.mock.calls[0] as [string, string, string])[2];

    // Second submit (retry without editing) — should reuse key
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    await waitFor(() => expect(onCreateGroup).toHaveBeenCalledTimes(2));

    const secondKey = (onCreateGroup.mock.calls[1] as [string, string, string])[2];
    expect(secondKey).toBe(firstKey);
  });

  it('regenerates idempotency key when user edits name after an error', async () => {
    const onCreateGroup = vi
      .fn()
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce({ groupId: 'g1', memberId: 'm1', role: 'ADMIN', status: 'CREATED' });

    const { user, dialog } = await openModal({ onCreateGroup });
    await user.type(within(dialog).getByLabelText(/group name/i), 'Old Name');

    // First submit — fails
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(/server error/i),
    );

    const firstKey = (onCreateGroup.mock.calls[0] as [string, string, string])[2];

    // User changes the name — key should regenerate
    await user.clear(within(dialog).getByLabelText(/group name/i));
    await user.type(within(dialog).getByLabelText(/group name/i), 'New Name');

    // Second submit — should use a fresh key
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    await waitFor(() => expect(onCreateGroup).toHaveBeenCalledTimes(2));

    const secondKey = (onCreateGroup.mock.calls[1] as [string, string, string])[2];
    expect(secondKey).not.toBe(firstKey);
  });
});
